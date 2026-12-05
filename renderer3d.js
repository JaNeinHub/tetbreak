/* TetBreak's single-context WebGL 2 arena, dock and placement camera.
 * render(now, state) uses requestAnimationFrame time (ms). Pass state.game or the
 * board, n and tray directly. Optional interaction state includes lockedLayer,
 * ghost { ox, oy, oz, piece, planes, lineSet }, drag { slot, piece, x, y,
 * touchLiftPx }, blockedGhost, isolatedPlane, nearPlanes, selectedSlot, hoverSlot,
 * aiming, fits, rotAnims, placeFx, returning, keptAnim, dealT0, dealSlots,
 * resultInsetBottom and resultInsetRight. Animation
 * start times use the same millisecond clock as render().
 * Coordinates returned by layout and projection methods are client CSS pixels.
 */
(function (root) {
  'use strict';

  const TAU = Math.PI * 2;
  const HALF_PI = Math.PI / 2;
  const AXES = ['x', 'y', 'z'];
  const PLINTH_OVERHANG = 0.181, PLINTH_DEPTH = 0.42;
  // Half-width beyond the cage, center depth below the floor, and slab thickness.
  const PLINTH_TIERS = [[0.175, 0.19, 0.29], [0.095, 0.071, 0.12], [0.01, 0.345, 0.13]];

  function boardSupport(n, horizontal, vertical) {
    const half = n / 2;
    let extent = half * (horizontal + Math.abs(vertical));
    for (const [overhang, depth, thickness] of PLINTH_TIERS) {
      extent = Math.max(extent, (half + overhang) * horizontal
        - (half + depth) * vertical + thickness / 2 * Math.abs(vertical));
    }
    return Math.max(extent, (half + PLINTH_OVERHANG) * horizontal - (half + 0.116) * vertical);
  }
  const FANFARE_OFFSETS = [490, 582, 674, 766, 858];
  const VOXEL_STRIDE = 17;
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const saturate = (x) => clamp(x, 0, 1);
  const smooth = (t) => t * t * (3 - 2 * t);
  const progressOf = (fx, now, duration) => fx ? saturate((now - fx.t0) / (fx.duration || duration)) : 1;
  const TURN_MS = 165;
  const REST_ROTATION = { q: [0, 0, 0, 1], angle: 0 };

  function axisQuaternion(axis, angle) {
    const s = Math.sin(angle / 2);
    return [axis === 'x' ? s : 0, axis === 'y' ? s : 0, axis === 'z' ? s : 0, Math.cos(angle / 2)];
  }

  function composeQuaternions([x, y, z, w], [a, b, c, d]) {
    const q = [
      w * a + x * d + y * c - z * b,
      w * b - x * c + y * d + z * a,
      w * c + x * b - y * a + z * d,
      w * d - x * a - y * b - z * c
    ];
    const scale = (q[3] < 0 ? -1 : 1) / Math.hypot(...q);
    return q.map(component => component * scale);
  }

  function rotationOffset(rotation, now) {
    const remaining = (1 - progressOf(rotation, now, TURN_MS)) ** 3;
    if (!remaining) return REST_ROTATION;
    if (rotation.fromAngle != null || !rotation.qFrom) {
      const axis = rotation.axis || 'y';
      const angle = (rotation.fromAngle ?? -(rotation.dir ?? 1) * HALF_PI) * remaining;
      return { q: axisQuaternion(axis, angle), axis, angle };
    }
    // SLERP to identity keeps the axis fixed and scales the shortest arc.
    const [x, y, z, w] = rotation.qFrom;
    const sinHalf = Math.hypot(x, y, z);
    if (!sinHalf) return REST_ROTATION;
    const half = Math.atan2(sinHalf, Math.abs(w)) * remaining;
    const k = (w < 0 ? -1 : 1) * Math.sin(half) / sinHalf;
    return { q: [x * k, y * k, z * k, Math.cos(half)], angle: 2 * half };
  }
  const lerp = (a, b, t) => a + (b - a) * t;
  const range = (a, b) => lerp(a, b, Math.random());
  const rect = (x, y, w, h) => ({ x, y, w, h, cx: x + w / 2, cy: y + h / 2 });
  const inRect = (x, y, r) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
  function dealProgress(state, slot, now) {
    const slots = state.dealSlots;
    const dealt = !slots || (slots.has ? slots.has(slot) : slots.includes(slot));
    return dealt && state.dealT0 != null ? saturate((now - state.dealT0 - slot * 65) / 450) : 1;
  }
  const rgb = (hex) =>
    [hex >> 16, (hex >> 8) & 255, hex & 255].map((v) => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
  const PALETTE = [
    0x29354a, 0xff5e57, 0xffb536, 0x7ed957, 0x1ee0b8, 0x3aa8ff, 0xa16bff, 0xff63b1, 0x5a6075, 0xffd466
  ].map(rgb);
  const STONE = PALETTE[8],
    GOLD = PALETTE[9],
    GOLD_CORE = [1.35, 1.12, 0.62],
    ICE = rgb(0x8bebf1);
  const EDGE = rgb(0x82acc2),
    SLATE = rgb(0x283345),
    BASE = rgb(0x192333);
  const colorAt = (id) => PALETTE[id] || ICE;
  const CORAL = [1, 0.24, 0.34];
  const EMPTY = [];
  const colorMix = (out, a, b, t) => {
    for (let k = 0; k < 3; k++) out[k] = lerp(a[k], b[k], t);
    return out;
  };

  // Perceptual RGB encoding gives RGBA8 scene and bloom targets headroom up to 4.0
  // in linear light and preserves dim gradients without a float framebuffer extension.
  const GLSL = '#version 300 es\nprecision highp float;\n';
  const hdr = `
    vec3 encodeLight(vec3 x) { return 0.5 * sqrt(max(x, vec3(0.0))); }
    vec3 decodeLight(vec3 x) { return 4.0 * x * x; }`;
  const screenVS =
    GLSL +
    `
    out vec2 uv;
    void main() {
      uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
      gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
    }`;
  const atmosphereFS =
    GLSL +
    hdr +
    `
    in vec2 uv;
    out vec4 frag;
    uniform vec2 uSize;
    uniform float uTime, uCombo, uClearBeat;
    float hash(vec2 p) {
      vec3 q = fract(vec3(p.xyx) * 0.1031);
      q += dot(q, q.yzx + 33.33);
      return fract((q.x + q.y) * q.z);
    }
    void main() {
      vec2 p = (uv - vec2(0.5, 0.55)) * vec2(uSize.x/uSize.y, 1.0);
      float halo = exp(-dot(p * vec2(1.7, 2.4), p * vec2(1.7, 2.4)) * 1.7);
      float haze = exp(-dot(p + vec2(0.32,-0.05), p + vec2(0.32,-0.05))*7.0);
      vec3 c = vec3(.005,.009,.019) + halo * vec3(.012,.025,.040);
      c += haze * mix(vec3(.002,.012,.014), vec3(.03,.008,.018), uCombo);
      float fold = p.y + p.x*.3 + .12*sin(p.x*3.4 + uTime*.026);
      c += exp(-abs(fold + .1)*11.0) * halo * vec3(.003,.005,.012);
      c += uClearBeat * halo * (vec3(.023,.011,.029)*haze
           + vec3(.019,.046,.057)*exp(-abs(fold+.1)*7.));
      // Sparse pinpoint stars stay behind the moving 3D dust.
      vec2 st = p * 113.0;
      vec2 cell=floor(st);
      float star = hash(cell);
      vec2 spot=fract(st)-(.23+.54*vec2(hash(cell+17.1),hash(cell+31.7)));
      float dotStar = exp(-dot(spot,spot)*48.0);
      c += vec3(.12,.19,.25) * step(.978,star)*dotStar*.34;
      frag = vec4(encodeLight(c) + (hash(gl_FragCoord.xy)-.5)/255.0, 1.0);
    }`;
  const voxelVS =
    GLSL +
    `
    layout(location=0) in vec3 position;
    layout(location=1) in vec3 normal;
    layout(location=2) in vec3 offset;
    layout(location=3) in vec3 scale;
    layout(location=4) in vec3 rotation;
    layout(location=5) in vec4 color;
    layout(location=6) in vec4 material;
    uniform mat4 uVP;
    out vec3 vNormal, vLocal, vWorld;
    out vec4 vColor;
    flat out vec4 vMaterial;
    vec3 rotateXYZ(vec3 p) {
      vec3 s=sin(rotation), c=cos(rotation);
      p.yz = mat2(c.x,s.x,-s.x,c.x)*p.yz;
      p.xz = mat2(c.y,-s.y,s.y,c.y)*p.xz;
      p.xy = mat2(c.z,s.z,-s.z,c.z)*p.xy;
      return p;
    }
    void main() {
      vWorld=offset + rotateXYZ(position*scale);
      gl_Position = uVP * vec4(vWorld, 1.0);
      vNormal = rotateXYZ(normal/max(scale,vec3(.0001)));
      vLocal = position;
      vColor=color;
      vMaterial=material;
    }`;
  const voxelFS =
    GLSL +
    hdr +
    `
    in vec3 vNormal, vLocal, vWorld;
    flat in vec4 vMaterial;
    in vec4 vColor;
    uniform vec3 uView, uSpillOrigin;
    uniform float uClearGlow;
    out vec4 frag;
    void main() {
      vec3 n=normalize(vNormal), v=uView;
      vec3 key=normalize(vec3(-5.,8.6,6.6)-vWorld*.40), fill=normalize(vec3(.78,.28,-.45));
      vec3 rimLight=normalize(vec3(-.47,.56,-.70));
      float nl=max(dot(n,key),0.), nf=max(dot(n,fill),0.), nr=max(dot(n,rimLight),0.);
      float hemi=n.y*.5+.5, fres=pow(1.-clamp(dot(n,v),0.,1.),3.);
      vec3 h=normalize(key+v), fh=normalize(fill+v);
      float spec=pow(max(dot(n,h),0.),72.), gloss=pow(max(dot(n,h),0.),14.);
      float stripe=pow(max(dot(n,fh),0.),54.);
      float ao=vMaterial.y*mix(.78,1.,smoothstep(-.5,.20,vLocal.y));
      // Bits -X,+X,-Y,+Y,-Z,+Z describe the faces touching another ceramic.
      int neighbors=int(vMaterial.w);
      vec3 sharedFace=vec3((neighbors >> (vLocal.x<0.?0:1)) & 1,
                           (neighbors >> (vLocal.y<0.?2:3)) & 1,
                           (neighbors >> (vLocal.z<0.?4:5)) & 1);
      vec3 contact=sharedFace*smoothstep(vec3(.39),vec3(.49),abs(vLocal));
      float seam=max(contact.x,max(contact.y,contact.z))*(1.-vMaterial.z);
      float shoulder=mix(1.,mix(.28,.50,smoothstep(.56,.96,ao)),seam);
      vec3 base=vColor.rgb;
      vec3 diffuse=base*(mix(vec3(.16,.18,.25),vec3(.48,.52,.62),hemi)
           + vec3(.98,.86,.72)*nl + vec3(.13,.22,.33)*nf);
      float glaze=mix(.35,1.,ao)*shoulder;
      vec3 lit=diffuse*ao + glaze*(vec3(1.,.92,.76)*(spec*.95+gloss*.10)
               + vec3(.49,.84,1.)*stripe*.64 + fres*(.12+nr*.4)*vec3(.88,.68,.94));
      // Wide softbox reflection in the glaze, strongest along the curved shoulder.
      vec3 reflection=reflect(-v,n);
      float softbox=smoothstep(.70,.96,dot(reflection,normalize(vec3(-.32,.82,.46))));
      lit+=glaze*vec3(.98,.90,.80)*softbox*(.035+.13*fres)*mix(.65,1.,vLocal.y+.5);
      vec3 edgeCoord=abs(vLocal);
      float second=max(min(edgeCoord.x,edgeCoord.y),min(max(edgeCoord.x,edgeCoord.y),edgeCoord.z));
      float bevel=smoothstep(.398,.489,second);
      lit += base*vMaterial.x*(.52+.55*bevel*shoulder);
      float glass=vMaterial.z;
      vec3 ice=mix(base,vec3(.65,.94,1.),.24)*(.50+vMaterial.x*.48+bevel*1.25)
               + fres*vec3(.34,.59,.65);
      lit=mix(lit,ice,glass);
      vec3 toSpill=uSpillOrigin-vWorld;
      float incidence=max(dot(n,toSpill*inversesqrt(max(.001,dot(toSpill,toSpill)))),0.);
      lit+=vec3(1.,.51,.19)*uClearGlow*(.18+.82*incidence)/(1.+.42*dot(toSpill,toSpill));
      float coverage=min(1.,vColor.a*(1.+glass*(bevel*2.+fres*.48)));
      frag=vec4(encodeLight(lit),coverage);
    }`;

  // Screen-width ribbons keep the cage and guides legible on mobile GPUs where lineWidth is 1.
  const lineVS =
    GLSL +
    `
    layout(location=0) in vec3 start;
    layout(location=1) in vec3 finish;
    layout(location=2) in vec4 color;
    layout(location=3) in float width;
    uniform mat4 uVP;
    uniform vec2 uSize;
    out vec4 vColor;
    out float vAcross;
    flat out float vHalfWidth;
    void main(){
      vec4 a=uVP*vec4(start,1.), b=uVP*vec4(finish,1.);
      vec2 delta=(b.xy/b.w-a.xy/a.w)*uSize;
      vec2 perp=vec2(-delta.y,delta.x)/max(.001,length(delta));
      float side=float((gl_VertexID & 1)*2-1);
      vec4 p=gl_VertexID<2?a:b;
      p.xy+=perp*side*(width+1.)/uSize*p.w;
      gl_Position=p;
      vAcross=side*(width+1.)*.5;
      vHalfWidth=width*.5;
      vColor=color;
    }`;
  const lineFS =
    GLSL +
    hdr +
    `
    in vec4 vColor; in float vAcross; flat in float vHalfWidth;
    out vec4 frag;
    void main(){
      float fade=1.-smoothstep(max(0.,vHalfWidth-.5),vHalfWidth+.5,abs(vAcross));
      frag=vec4(encodeLight(vColor.rgb),vColor.a*fade);
    }`;
  const planeVS =
    GLSL +
    `
    uniform mat4 uVP;
    uniform vec3 uCenter;
    uniform vec2 uExtent;
    uniform int uAxis;
    out vec2 vUV;
    void main(){
      vec2 uv=vec2(gl_VertexID&1,gl_VertexID>>1);
      vec2 p=(uv-.5)*uExtent;
      vec3 w=uAxis==0?vec3(0.,p.y,p.x):(uAxis==1?vec3(p.x,0.,p.y):vec3(p.x,p.y,0.));
      gl_Position=uVP*vec4(uCenter+w,1.);
      vUV=uv;
    }`;
  const planeFS =
    GLSL +
    hdr +
    `
    in vec2 vUV;
    uniform vec3 uColor;
    uniform float uAlpha, uCells, uTime;
    uniform int uKind;
    uniform highp sampler2D uFloor; // lowest ceramic's linear color and contact strength
    out vec4 frag;
    void main(){
      vec2 coords=vUV*uCells, d=abs(fract(coords+.5)-.5);
      vec2 dd=max(fwidth(coords),vec2(.0001));
      vec2 line=1.-smoothstep(vec2(0.),dd*(uKind==6?.72:1.08),d);
      float grid=max(line.x,line.y);
      vec2 xy=vUV*2.-1.;
      float edgeDist=1.-max(abs(xy.x),abs(xy.y));
      float border=1.-smoothstep(0.,max(.004,fwidth(edgeDist)*1.5),edgeDist);
      vec3 c=uColor; float alpha=uAlpha;
      if(uKind==0){ // enamel inlays and a small crosshair in every tile
        vec2 cell=abs(fract(coords)-.5);
        vec2 ticks=(1.-smoothstep(vec2(0.),dd*1.1,cell))*step(cell.yx,vec2(.077));
        float pip=max(ticks.x,ticks.y);
        float tile=smoothstep(.015,.13,min(d.x,d.y));
        c=mix(vec3(.033,.064,.083),vec3(.055,.105,.122),tile)
             +uColor*(grid*.36+pip*.29+border*.33);
        float shadow=0., totalBounce=0.;
        vec3 bounce=vec3(0.);
        ivec2 tileId=ivec2(floor(coords));
        for(int z=-1;z<=1;z++) for(int x=-1;x<=1;x++){
          ivec2 source=tileId+ivec2(x,z);
          if(all(greaterThanEqual(source,ivec2(0))) && all(lessThan(source,ivec2(min(uCells,8.))))){
            vec2 off=max(abs(coords-(vec2(source)+vec2(.65,.39)))-vec2(.35),vec2(0.));
            vec4 sourceTile=texelFetch(uFloor,source,0);
            shadow=max(shadow,sourceTile.a*exp(-dot(off,off)*9.));
            float weight=sourceTile.a*exp(-dot(off,off)*3.5);
            bounce+=sourceTile.rgb*weight;
            totalBounce+=weight;
          }
        }
        c*=1.-shadow*.64;
        c+=bounce/max(1.,totalBounce)*vec3(.145,.116,.097)*(.7+.3*tile);
      }else if(uKind==6){ // fine crystal grid viewed through the underside
        alpha*=.72*grid+.4*border;
      }else if(uKind==1){ // targeting slice
        alpha*=.025+.28*grid+.72*border;
      }else if(uKind==2){ // plane about to ignite
        float phase=fract((coords.x+coords.y)*.14-uTime*.66);
        float ripple=exp(-pow((phase-.54)*12.,2.));
        alpha*=.12+.56*grid+border*.65+ripple*.42;
        c*=1.24+ripple;
      }else if(uKind==3){ // coordinate projection
        alpha*=.18+.65*border+.34*exp(-dot(xy,xy)*4.);
      }else if(uKind==4){ // annulus with a luminous core and a diffuse outer halo
        float radius=length(xy), dist=abs(radius-.86);
        float aa=max(fwidth(radius),.0025);
        float core=1.-smoothstep(.008,.015+aa,dist);
        alpha*=core+exp(-dist*47.)*.5;
        c*=1.+core*.85;
      }else{ // contact pool under dock ceramics
        alpha*=exp(-dot(xy,xy)*3.2)*(1.-smoothstep(.67,1.,length(xy)));
      }
      if(alpha<.001) discard;
      frag=vec4(encodeLight(c),min(alpha,1.));
    }`;
  const pointVS =
    GLSL +
    `
    layout(location=0) in vec3 position;
    layout(location=1) in vec4 color;
    layout(location=2) in float size;
    uniform mat4 uVP;
    uniform float uPixels;
    out vec4 vColor;
    void main(){
      gl_Position=uVP*vec4(position,1.);
      gl_PointSize=clamp(size*uPixels,1.4,72.);
      vColor=color;
    }`;
  const pointFS =
    GLSL +
    hdr +
    `
    in vec4 vColor; out vec4 frag;
    void main(){
      vec2 p=gl_PointCoord*2.-1.;
      float r=dot(p,p);
      if(r>1.) discard;
      float alpha=exp(-r*4.8)*(1.-smoothstep(.59,1.,r));
      frag=vec4(encodeLight(vColor.rgb),vColor.a*alpha);
    }`;
  const extractFS =
    GLSL +
    hdr +
    `
    in vec2 uv; uniform sampler2D uImage; uniform vec2 uStep; out vec4 frag;
    vec3 bright(vec2 at) {
      vec3 c=decodeLight(texture(uImage,at).rgb);
      float peak=max(c.r,max(c.g,c.b));
      return c*smoothstep(.60,1.65,peak)*.75;
    }
    void main(){
      vec3 sum=bright(uv+uStep*vec2(-1,-1))+bright(uv+uStep*vec2(1,-1))
              +bright(uv+uStep*vec2(-1,1))+bright(uv+uStep);
      frag=vec4(encodeLight(sum*.25),1.);
    }`;
  const blurFS =
    GLSL +
    hdr +
    `
    in vec2 uv; uniform sampler2D uImage; uniform vec2 uStep; out vec4 frag;
    void main(){
      // Bilinear sampling pairs adjacent taps of a symmetric nine-tap Gaussian.
      vec3 c=decodeLight(texture(uImage,uv).rgb)*.227027;
      c+=(decodeLight(texture(uImage,uv-uStep*1.384615).rgb)
        + decodeLight(texture(uImage,uv+uStep*1.384615).rgb))*.316216;
      c+=(decodeLight(texture(uImage,uv-uStep*3.230769).rgb)
        + decodeLight(texture(uImage,uv+uStep*3.230769).rgb))*.070270;
      frag=vec4(encodeLight(c),1.);
    }`;
  const compositeFS =
    GLSL +
    hdr +
    `
    in vec2 uv; uniform sampler2D uImage, uGlow;
    uniform float uPulse, uAA; uniform vec2 uStep, uTexel; out vec4 frag;
    float luminance(vec3 c){ return dot(c,vec3(.299,.587,.114)); }
    vec3 smoothEdges(vec3 center){
      float l=luminance(center);
      float nw=luminance(texture(uImage,uv+vec2(-1,1)*uTexel).rgb);
      float ne=luminance(texture(uImage,uv+vec2(1,1)*uTexel).rgb);
      float sw=luminance(texture(uImage,uv+vec2(-1,-1)*uTexel).rgb);
      float se=luminance(texture(uImage,uv+vec2(1,-1)*uTexel).rgb);
      float low=min(l,min(min(nw,ne),min(sw,se))),high=max(l,max(max(nw,ne),max(sw,se)));
      if(high-low<max(.025,high*.12)) return center;
      vec2 dir=vec2(sw+se-nw-ne,nw+sw-ne-se);
      dir=clamp(dir/(min(abs(dir.x),abs(dir.y))+.04),vec2(-4.),vec2(4.))*uTexel;
      vec3 pair=(texture(uImage,uv-dir*.25).rgb+texture(uImage,uv+dir*.25).rgb)*.5;
      return mix(center,pair,.73);
    }
    void main(){
      vec2 offset=(uv-.5)*uStep*4.*uPulse;
      vec3 scene=texture(uImage,uv).rgb;
      if(uAA>.5) scene=smoothEdges(scene);
      if(uPulse>.012){
        scene.r=texture(uImage,uv+offset).r;
        scene.b=texture(uImage,uv-offset).b;
      }
      vec3 c=decodeLight(scene)+decodeLight(texture(uGlow,uv).rgb)*.39;
      c*=1.-.17*dot(uv-.5,uv-.5);
      vec3 aces=clamp((c*(2.51*c+.03))/(c*(2.43*c+.59)+.14),0.,1.);
      frag=vec4(pow(aces,vec3(1./2.2)),1.);
    }`;

  const panelFS =
    GLSL +
    hdr +
    `
    in vec2 uv; uniform vec2 uSize; uniform vec3 uColor; uniform float uLift,uEmpty;
    out vec4 frag;
    void main(){
      vec2 p=(uv-.5)*uSize;
      vec2 extent=vec2(uSize.x*.484,min(70.,uSize.y*.38));
      float radius=min(extent.x*.18,16.);
      vec2 q=abs(p)-(extent-radius);
      float dist=length(max(q,0.))+min(max(q.x,q.y),0.)-radius;
      float edge=1.-smoothstep(.25,1.3,abs(dist+.5));
      float covered=1.-smoothstep(-.5,.5,dist);
      if(covered<.001) discard;
      float light=exp(-dot((p+vec2(.13,.25)*extent)/extent,(p+vec2(.13,.25)*extent)/extent)*2.);
      vec3 body=vec3(.014,.023,.037)+light*uColor*(.022+uLift*.035);
      vec3 outline=mix(vec3(.085,.135,.17),uColor,.22+uLift*.61);
      vec3 col=mix(body,outline,edge*(.57+.36*uLift));
      frag=vec4(encodeLight(col),covered*(.93-uEmpty*.35));
    }`;

  function makeBeveledCube() {
    const vertices = [],
      indices = [];
    const bevel = 0.092,
      flat = 0.5 - bevel;
    const steps = [-0.5, -flat - bevel * 0.42, -flat, flat, flat + bevel * 0.42, 0.5];
    // Parameterize the six surfaces of a rounded box. Duplicate seam vertices have
    // identical position AND normal, including where three corner patches meet.
    for (let axis = 0; axis < 3; axis++)
      for (const sign of [-1, 1]) {
        const first = vertices.length / 6;
        for (const v of steps)
          for (const u of steps) {
            const p = [0, 0, 0];
            p[axis] = sign * 0.5;
            p[(axis + 1) % 3] = u;
            p[(axis + 2) % 3] = v;
            const inner = p.map((t) => clamp(t, -flat, flat));
            const normal = p.map((t, i) => t - inner[i]);
            const length = Math.hypot(...normal);
            for (let i = 0; i < 3; i++) normal[i] /= length;
            vertices.push(...inner.map((t, i) => t + normal[i] * bevel), ...normal);
          }
        for (let j = 0; j < 5; j++)
          for (let i = 0; i < 5; i++) {
            const a = first + j * 6 + i,
              b = a + 1,
              c = a + 6,
              d = c + 1;
            if (sign > 0) indices.push(a, b, d, a, d, c);
            else indices.push(a, d, b, a, c, d);
          }
      }
    return { vertices: new Float32Array(vertices), indices: new Uint16Array(indices) };
  }

  class Batch {
    constructor(stride, capacity) {
      this.stride = stride;
      this.data = new Float32Array(stride * capacity);
      this.count = 0;
    }
    next() {
      const offset = this.count++ * this.stride;
      if (offset >= this.data.length) {
        const larger = new Float32Array(this.data.length * 2);
        larger.set(this.data);
        this.data = larger;
      }
      return offset;
    }
    voxel(x, y, z, sx, sy, sz, color, alpha = 1, emission = 0, ao = 1, glass = 0, rx = 0, ry = 0, rz = 0, neighbors = 0) {
      const i = this.next(),
        a = this.data;
      a[i] = x;
      a[i + 1] = y;
      a[i + 2] = z;
      a[i + 3] = sx;
      a[i + 4] = sy;
      a[i + 5] = sz;
      a[i + 6] = rx;
      a[i + 7] = ry;
      a[i + 8] = rz;
      a[i + 9] = color[0];
      a[i + 10] = color[1];
      a[i + 11] = color[2];
      a[i + 12] = alpha;
      a[i + 13] = emission;
      a[i + 14] = ao;
      a[i + 15] = glass;
      a[i + 16] = neighbors;
    }
    line(x, y, z, ex, ey, ez, color, alpha, width) {
      const i = this.next(),
        a = this.data;
      a[i] = x;
      a[i + 1] = y;
      a[i + 2] = z;
      a[i + 3] = ex;
      a[i + 4] = ey;
      a[i + 5] = ez;
      a[i + 6] = color[0];
      a[i + 7] = color[1];
      a[i + 8] = color[2];
      a[i + 9] = alpha;
      a[i + 10] = width;
    }
    point(x, y, z, color, alpha, size) {
      const i = this.next(),
        a = this.data;
      a[i] = x;
      a[i + 1] = y;
      a[i + 2] = z;
      a[i + 3] = color[0];
      a[i + 4] = color[1];
      a[i + 5] = color[2];
      a[i + 6] = alpha;
      a[i + 7] = size;
    }
  }

  function makeCamera() {
    return {
      vp: new Float32Array(16),
      right: new Float32Array(3),
      up: new Float32Array(3),
      back: new Float32Array(3),
      target: new Float64Array(3),
      pixels: 1
    };
  }
  function aim(cam, r, yaw, pitch, pixels, tx, ty, tz, depth, offsetX = 0, offsetY = 0) {
    const cy = Math.cos(yaw),
      sy = Math.sin(yaw),
      cp = Math.cos(pitch),
      sp = Math.sin(pitch);
    const right = cam.right,
      up = cam.up,
      back = cam.back;
    right[0] = cy;
    right[1] = 0;
    right[2] = -sy;
    up[0] = -sy * sp;
    up[1] = cp;
    up[2] = -cy * sp;
    back[0] = sy * cp;
    back[1] = sp;
    back[2] = cy * cp;
    const m = cam.vp,
      kx = (2 * pixels) / r.w,
      ky = (2 * pixels) / r.h;
    for (let i = 0; i < 3; i++) {
      m[i * 4] = kx * right[i];
      m[i * 4 + 1] = ky * up[i];
      m[i * 4 + 2] = -back[i] / depth;
    }
    m[12] = -(tx * m[0] + ty * m[4] + tz * m[8]) + (2 * offsetX) / r.w;
    m[13] = -(tx * m[1] + ty * m[5] + tz * m[9]) - (2 * offsetY) / r.h;
    m[14] = -(tx * m[2] + ty * m[6] + tz * m[10]);
    m[15] = 1;
    cam.target[0] = tx;
    cam.target[1] = ty;
    cam.target[2] = tz;
    cam.pixels = pixels;
  }

  function compile(gl, vs, fs) {
    function shader(type, source) {
      const s = gl.createShader(type);
      gl.shaderSource(s, source);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(s);
        gl.deleteShader(s);
        throw Error(log);
      }
      return s;
    }
    const p = gl.createProgram();
    const shaders = [];
    try {
      shaders.push(shader(gl.VERTEX_SHADER, vs));
      shaders.push(shader(gl.FRAGMENT_SHADER, fs));
      for (const s of shaders) gl.attachShader(p, s);
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(p));
      const info = { id: p };
      const count = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
      for (let k = 0; k < count; k++) {
        const name = gl.getActiveUniform(p, k).name;
        info[name] = gl.getUniformLocation(p, name);
      }
      return info;
    } catch (error) {
      gl.deleteProgram(p);
      throw error;
    } finally {
      for (const s of shaders) gl.deleteShader(s);
    }
  }

  const NEIGHBORS = [];
  for (let z = -1; z <= 1; z++)
    for (let y = -1; y <= 1; y++)
      for (let x = -1; x <= 1; x++) {
        const d = Math.abs(x) + Math.abs(y) + Math.abs(z);
        if (d !== 1 && d !== 2) continue;
        const faceBit = d === 2 ? 0 : x ? (x < 0 ? 1 : 2) : y ? (y < 0 ? 4 : 8) : (z < 0 ? 16 : 32);
        NEIGHBORS.push([x, y, z, d === 1 ? 0.052 : 0.018, faceBit]);
      }

  // Rotating a tray piece swaps in the cell array for its new orientation.
  const contactsByCells = new WeakMap();
  function pieceContacts(cells) {
    if (!contactsByCells.has(cells)) {
      contactsByCells.set(cells, cells.map(([x, y, z]) => {
        let ao = 1, neighbors = 0;
        for (const [dx, dy, dz, weight, bit] of NEIGHBORS) {
          if (cells.some(([cx, cy, cz]) => cx === x + dx && cy === y + dy && cz === z + dz)) {
            ao -= weight;
            neighbors |= bit;
          }
        }
        return { ao: Math.max(0.52, ao), neighbors };
      }));
    }
    return contactsByCells.get(cells);
  }

  class TBRenderer3D {
    static chainRotationAnim(prevAnim, axis, dir, now, duration = TURN_MS) {
      const current = rotationOffset(prevAnim, now);
      const inverseStep = -dir * HALF_PI;
      let anim, arc;
      if (!current.angle || current.axis === axis) {
        // Preserve winding when a player queues more than half a turn on one axis.
        const fromAngle = current.angle + inverseStep;
        anim = { axis, fromAngle, qFrom: axisQuaternion(axis, fromAngle) };
        arc = Math.abs(fromAngle);
      } else {
        // rotateCells has already applied the step to the destination geometry.
        const qFrom = composeQuaternions(current.q, axisQuaternion(axis, inverseStep));
        anim = { qFrom };
        arc = 2 * Math.acos(clamp(qFrom[3], 0, 1));
      }
      // Restarting the cubic also restarts its peak speed. Allow 15% more time per
      // quarter-turn on interrupts to bound travel even when two inputs share a frame.
      const timeScale = current.angle ? Math.max(1, 1.15 * arc / HALF_PI) : 1;
      return { ...anim, t0: now, duration: duration * timeScale };
    }
    chainRotationAnim(prevAnim, axis, dir, now, duration) {
      return TBRenderer3D.chainRotationAnim(prevAnim, axis, dir, now, duration);
    }
    constructor(canvas) {
      this.canvas = canvas;
      const gl = (this.gl = canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: false,
        preserveDrawingBuffer: false,
        powerPreference: 'high-performance'
      }));
      this.ok = false;
      if (!gl) throw new Error('TetBreak 3D requires a WebGL 2 graphics context.');
      this.n = 4;
      this.w = 1;
      this.h = 1;
      this.dpr = 1;
      this.yaw = this.targetYaw = Math.PI * 0.25;
      this.pitch = this.targetPitch = 0.56;
      this.zoom = this.targetZoom = 1;
      this.resultInsetBottom = 0;
      this.resultInsetRight = 0;
      this.yawVelocity = 0;
      this.pitchVelocity = 0;
      this.zoomVelocity = 0;
      this.recoil = 0;
      this.recoilVelocity = 0;
      this.trauma = 0;
      this.freeze = 0;
      this.pulse = 0;
      this.clearPulse = null;
      this.clearGlow = 0;
      this.clearBeat = 0;
      this.spillOrigin = [0, 0, 0];
      this.combo = 0;
      this.time = 0;
      this.bobTime = 0;
      this.wobbleTime = 0;
      this.aimBobFreeze = false;
      this.lastNow = null;
      this.disposed = false;
      this.main = makeCamera();
      this.fxCam = { ...this.main, vp: new Float32Array(16) };
      this.mini = makeCamera();
      this.solid = new Batch(VOXEL_STRIDE, 512);
      this.debrisBatch = new Batch(VOXEL_STRIDE, 260);
      this.plinthGlass = new Batch(VOXEL_STRIDE, 2);
      this.glass = new Batch(VOXEL_STRIDE, 256);
      this.ghostBatch = new Batch(VOXEL_STRIDE, 24);
      this.ghostMotion = this.lastRenderedGhost = null;
      this.lines = new Batch(11, 256);
      this.points = new Batch(8, 512);
      this.markers = new Batch(8, 128);
      this.mixColor = [0, 0, 0];
      this.pillarColor = [0, 0, 0];
      this.shards = [];
      this.sparks = [];
      this.rings = [];
      this.clearFlashes = [];
      this.glassOrder = [];
      this.slotLift = [];
      this.slotRects = [];
      this.trayHistory = [];
      this.ao = new Float32Array(0);
      this.lastBoard = new Uint8Array(0);
      this.floorLayer = new Int16Array(64);
      this.floorColor = new Float32Array(64 * 4);
      this.cutaway = new Float32Array(0);
      this.columns = new Uint8Array(0);
      this.dustPhase = 0;
      this.dust = Array.from({ length: 104 }, (_, i) => {
        // Low discrepancy sequences keep dust placement repeatable when a context is restored.
        const fract = (v) => v - Math.floor(v);
        return [
          (fract(i * 0.61803398875) - 0.5) * 3.9,
          (fract(i * 0.41421356) - 0.5) * 2.65,
          (fract(i * 0.75487766) - 0.5) * 3.7,
          fract(i * 0.5698403),
          fract(i * 0.32471796)
        ];
      });
      this.setBoardSize(4);
      this.onLost = (e) => {
        e.preventDefault();
        this.ok = false;
        this.lastNow = null;
        this.programs = null;
        this.resources = null;
        this.targets = null;
      };
      this.onRestored = () => {
        if (!this.disposed) this._init();
      };
      canvas.addEventListener('webglcontextlost', this.onLost);
      canvas.addEventListener('webglcontextrestored', this.onRestored);
      const bounds = canvas.getBoundingClientRect();
      this.resize(
        bounds.width || canvas.width || 1,
        bounds.height || canvas.height || 1,
        root.devicePixelRatio || 1
      );
      this._init();
    }
    _init() {
      const gl = this.gl;
      this.resources = { Buffer: [], VertexArray: [], Texture: [] };
      this.programs = {};
      try {
        const p = this.programs;
        p.sky = compile(gl, screenVS, atmosphereFS);
        p.voxel = compile(gl, voxelVS, voxelFS);
        p.line = compile(gl, lineVS, lineFS);
        p.plane = compile(gl, planeVS, planeFS);
        p.point = compile(gl, pointVS, pointFS);
        p.extract = compile(gl, screenVS, extractFS);
        p.blur = compile(gl, screenVS, blurFS);
        p.composite = compile(gl, screenVS, compositeFS);
        p.panel = compile(gl, screenVS, panelFS);
        this.emptyVAO = this._resource('VertexArray');
        const cube = makeBeveledCube();
        this.cubeVAO = this._resource('VertexArray');
        gl.bindVertexArray(this.cubeVAO);
        this._buffer(gl.ARRAY_BUFFER, cube.vertices, gl.STATIC_DRAW);
        this._attributes(0, [3, 3], 6, 0);
        this._buffer(gl.ELEMENT_ARRAY_BUFFER, cube.indices, gl.STATIC_DRAW);
        this.cubeIndices = cube.indices.length;
        this.voxelBuffer = this._buffer(gl.ARRAY_BUFFER, this.solid.data.byteLength, gl.DYNAMIC_DRAW);
        this._attributes(2, [3, 3, 3, 4, 4], VOXEL_STRIDE, 1);
        this.lineVAO = this._resource('VertexArray');
        gl.bindVertexArray(this.lineVAO);
        this.lineBuffer = this._buffer(gl.ARRAY_BUFFER, this.lines.data.byteLength, gl.DYNAMIC_DRAW);
        this._attributes(0, [3, 3, 4, 1], 11, 1);
        this.pointVAO = this._resource('VertexArray');
        gl.bindVertexArray(this.pointVAO);
        this.pointBuffer = this._buffer(gl.ARRAY_BUFFER, this.points.data.byteLength, gl.DYNAMIC_DRAW);
        this._attributes(0, [3, 4, 1], 8, 0);
        gl.bindVertexArray(null);
        this.floorTex = this._resource('Texture');
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, this.floorTex);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, 8, 8);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.useProgram(p.plane.id);
        gl.uniform1i(p.plane.uFloor, 2);
        gl.activeTexture(gl.TEXTURE0);
        this.floorDirty = true;
        this._makeTargets();
        this.ok = true;
        this.error = null;
      } catch (error) {
        this.error = error;
        this.ok = false;
        this._release();
        if (!gl.isContextLost()) console.error('TetBreak 3D renderer initialization failed', error);
      }
    }
    _resource(type) {
      const item = this.gl['create' + type]();
      this.resources[type].push(item);
      return item;
    }
    _buffer(target, data, usage) {
      const gl = this.gl,
        id = this._resource('Buffer');
      gl.bindBuffer(target, id);
      gl.bufferData(target, data, usage);
      return { id, capacity: typeof data === 'number' ? data : data.byteLength };
    }
    _attributes(start, sizes, stride, divisor) {
      const gl = this.gl;
      let offset = 0;
      for (let j = 0; j < sizes.length; j++) {
        gl.enableVertexAttribArray(start + j);
        gl.vertexAttribPointer(start + j, sizes[j], gl.FLOAT, false, stride * 4, offset * 4);
        gl.vertexAttribDivisor(start + j, divisor);
        offset += sizes[j];
      }
    }
    _upload(buffer, batch) {
      const gl = this.gl;
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer.id);
      if (buffer.capacity < batch.count * batch.stride * 4) {
        buffer.capacity = batch.data.byteLength;
        gl.bufferData(gl.ARRAY_BUFFER, buffer.capacity, gl.DYNAMIC_DRAW);
      }
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, batch.data, 0, batch.count * batch.stride);
    }
    _makeTargets() {
      const gl = this.gl;
      this._deleteTargets();
      this.targets = [];
      const w = this.canvas.width,
        h = this.canvas.height;
      for (let i = 0; i < 3; i++) {
        const width = i ? Math.max(1, w >> 1) : w,
          height = i ? Math.max(1, h >> 1) : h;
        const f = { id: gl.createFramebuffer(), color: gl.createTexture(), depth: null, w: width, h: height };
        this.targets.push(f);
        gl.bindTexture(gl.TEXTURE_2D, f.color);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.bindFramebuffer(gl.FRAMEBUFFER, f.id);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, f.color, 0);
        if (!i) {
          f.depth = gl.createRenderbuffer();
          gl.bindRenderbuffer(gl.RENDERBUFFER, f.depth);
          gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, width, height);
          gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, f.depth);
        }
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
          throw Error('Incomplete scene or bloom target.');
      }
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindRenderbuffer(gl.RENDERBUFFER, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    _deleteTargets() {
      const gl = this.gl;
      for (const f of this.targets || EMPTY) {
        gl.deleteFramebuffer(f.id);
        gl.deleteTexture(f.color);
        if (f.depth) gl.deleteRenderbuffer(f.depth);
      }
      this.targets = null;
    }
    _release() {
      this._deleteTargets();
      for (const p of Object.values(this.programs || {})) this.gl.deleteProgram(p.id);
      for (const [type, items] of Object.entries(this.resources || {})) {
        for (const item of items) this.gl['delete' + type](item);
      }
      this.programs = null;
      this.resources = null;
    }
    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      this.ok = false;
      this.canvas.removeEventListener('webglcontextlost', this.onLost);
      this.canvas.removeEventListener('webglcontextrestored', this.onRestored);
      this._release();
      this.shards.length = this.sparks.length = this.rings.length = this.clearFlashes.length = 0;
    }
    resize(w, h, dpr = 1) {
      this.w = Math.max(1, w);
      this.h = Math.max(1, h);
      const gl = this.gl;
      const limit =
        this.targetLimit ||
        (this.targetLimit =
          Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), gl.getParameter(gl.MAX_RENDERBUFFER_SIZE)) || 4096);
      this.dpr = Math.min(
        Math.max(0.5, dpr || 1),
        2,
        Math.sqrt(3000000 / (this.w * this.h)),
        limit / this.w,
        limit / this.h
      );
      const width = Math.max(1, Math.floor(this.w * this.dpr)),
        height = Math.max(1, Math.floor(this.h * this.dpr));
      if (this.canvas.width !== width || this.canvas.height !== height) {
        this.canvas.width = width;
        this.canvas.height = height;
        if (this.ok) this._makeTargets();
      }
      const bounds = this.canvas.getBoundingClientRect();
      this.fullRect = rect(bounds.left || 0, bounds.top || 0, this.w, this.h);
      this.isPortrait = this.w < 700 && this.h >= this.w;
      this.isShortLandscape = this.w > this.h && this.h < 520;
      const hud = this.canvas.parentElement?.querySelector('.hud');
      const controlsElement = hud?.querySelector('#dockControls');
      const controls = controlsElement?.getBoundingClientRect();
      if (this.isShortLandscape) {
        const head = Math.min(41, this.h * 0.108);
        const leftPad = Math.min(62, this.w * 0.08);
        const dockW = Math.min(256, Math.max(196, this.w * 0.30));
        let boardBottom = this.h - Math.min(44, this.h * 0.115);
        if (controls?.width && controls.height && controls.right > this.fullRect.x + leftPad &&
            controls.left < this.fullRect.x + this.w - dockW - 14 &&
            getComputedStyle(controlsElement).visibility === 'visible') {
          boardBottom = Math.min(boardBottom, controls.top - this.fullRect.y - 6);
        }
        const chipsElement = hud?.querySelector('#nearChips');
        const chips = chipsElement?.children.length ? chipsElement.getBoundingClientRect() : null;
        if (chips?.width && chips.height && chips.right > this.fullRect.x + leftPad &&
            chips.left < this.fullRect.x + this.w - dockW - 14) {
          boardBottom = Math.min(boardBottom, chips.top - this.fullRect.y - 6);
        }
        this.boardRect = rect(this.fullRect.x + leftPad, this.fullRect.y + head,
          Math.max(1, this.w - leftPad - dockW - 14), Math.max(1, boardBottom - head));
        this.dockRect = rect(this.fullRect.x + this.w - dockW - 8, this.fullRect.y + head + 4,
          dockW, Math.max(1, this.h - head - 14));
      } else {
        const portrait = this.isPortrait;
        const landT = !portrait && this.h < 800 ? clamp((this.h - 520) / 280, 0, 1) : 1;
        let head = portrait ? Math.min(112, this.h * 0.23)
          : (this.h < 800 ? lerp(56, 108, landT) : Math.min(108, this.h * 0.17));
        const sidePad = portrait ? Math.min(16, this.w * 0.035) : Math.max(72, this.w * 0.065);
        const dockTop = portrait ? this.h * 0.82
          : this.h - (this.h < 800 ? lerp(78, 160, landT) : clamp(this.h * 0.20, 100, 190));
        let boardBottom = portrait ? Math.min(this.h * 0.70, dockTop - Math.min(110, this.h * 0.21))
          : dockTop - (this.h < 800 ? lerp(74, 84, landT) : 84);
        // Account for live score text, safe-area insets and the extra Schwer controls.
        const score = hud?.querySelector('.score-hud')?.getBoundingClientRect();
        const center = this.fullRect.cx;
        if (score?.width && score.left <= center && score.right >= center)
          head = Math.max(head, score.bottom - this.fullRect.y + (portrait ? clamp((this.h - 596) * 0.25, 6, 62) : 2));
        if (controls?.width && controls.left <= center && controls.right >= center)
          boardBottom = Math.min(boardBottom, dockTop - controls.height - 8);
        this.boardRect = rect(this.fullRect.x + sidePad, this.fullRect.y + head,
          Math.max(1, this.w - 2 * sidePad), Math.max(1, boardBottom - head));
        const dockWidth = Math.min(this.w * 0.965, Math.max(350, Math.min(720, this.h * 0.96)));
        const dockH = Math.max(1, Math.min(this.h - dockTop, 190));
        this.dockRect = rect(this.fullRect.cx - dockWidth / 2, this.fullRect.y + dockTop, dockWidth, dockH);
      }
      this.baseBoardRect = this.boardRect;
      this.boardViewport = this._framebufferRect(this.boardRect);
      this.slotRects = [];
      this._aimBoard();
    }
    setBoardSize(n) {
      n = Math.max(1, Math.floor(n));
      if (this.ao.length !== n * n * n) {
        this.n = n;
        this.ao = new Float32Array(n * n * n);
        this.faceNeighbors = new Uint8Array(n * n * n);
        this.lastBoard = new Uint8Array(n * n * n);
        this.cutaway = new Float32Array(n * n * n);
        this.columns = new Uint8Array(n * n);
        this.shards.length = this.sparks.length = this.rings.length = this.clearFlashes.length = 0;
        this.ghostMotion = this.lastRenderedGhost = null;
        this.slotLift.length = 0;
        this.aoDirty = true;
      }
      if (this.boardRect) this._aimBoard();
    }
    getCameraState() {
      return { yaw: this.yaw, pitch: this.pitch, zoom: this.zoom };
    }
    getCameraBasis() {
      const { right, up, back } = this.main;
      return { right: [...right], up: [...up], back: [...back], yaw: this.yaw, pitch: this.pitch };
    }
    isCameraMoving() {
      return Math.abs(this.targetYaw - this.yaw) + Math.abs(this.targetPitch - this.pitch)
        + Math.abs(this.targetZoom - this.zoom) + Math.abs(this.yawVelocity)
        + Math.abs(this.pitchVelocity) + Math.abs(this.zoomVelocity) > 0.002;
    }
    orbitBy(dYaw, dPitch) {
      const yawSign = Math.cos(this.pitch) < 0 ? -1 : 1;
      this.targetYaw += dYaw * yawSign;
      this.targetPitch += dPitch;
    }
    nudgeCameraTarget(dYaw, dPitch) {
      this.targetYaw += dYaw;
      this.targetPitch += dPitch;
    }
    snapResultInsets(bottom, right) {
      this.resultInsetBottom = Math.max(0, bottom || 0);
      this.resultInsetRight = Math.max(0, right || 0);
      if (this.boardRect) this._aimBoard();
    }
    snapYaw(dir) {
      const yawSign = Math.cos(this.pitch) < 0 ? -1 : 1;
      this.targetYaw += Math.sign(dir) * yawSign * HALF_PI;
    }
    setCameraPreset(preset) {
      const yaw = preset === 'front' ? 0 : Math.PI * 0.25;
      const pitch = preset === 'high' ? 1.16 : preset === 'front' ? 0.21 : preset === 'under' ? -0.62 : 0.56;
      this.targetYaw += Math.atan2(Math.sin(yaw - this.targetYaw), Math.cos(yaw - this.targetYaw));
      this.targetPitch += Math.atan2(Math.sin(pitch - this.targetPitch), Math.cos(pitch - this.targetPitch));
      this.targetZoom = 1;
    }
    zoomBy(delta) {
      this.targetZoom = clamp(this.targetZoom + delta, 0.72, 1.36);
    }
    setZoomTarget(target) {
      this.targetZoom = clamp(target, 0.72, 1.36);
    }
    triggerBoardRecoil(strength = 1) {
      this.recoilVelocity -= clamp(strength, 0, 3) * 2.1;
    }
    triggerShake(strength = 0.45) {
      this.trauma = clamp(this.trauma + strength, 0, 1);
    }
    triggerHitStop(ms = 45) {
      this.freeze = Math.max(this.freeze, clamp(ms, 0, 350) * 0.001);
    }
    triggerClearPulse(planeCount = 1, axisCount = 1, streak = 1, boardCleared = false, fanfareOffsetsMs = null) {
      const multi = planeCount >= 2;
      this.clearPulse = {
        t0: performance.now(), gap: multi ? 63 : 75, notes: multi ? 6 : streak > 1 ? 5 : 4,
        strength: Math.min(1.35, 0.75 + 0.15 * planeCount + 0.1 * (axisCount - 1)),
        fanfareOffsets: boardCleared ? fanfareOffsetsMs || FANFARE_OFFSETS : EMPTY
      };
      this.spillOrigin.fill(0);
      this.clearGlow = this.clearPulse.strength;
    }
    _advanceClearLight(now) {
      if (!this.clearPulse) return;
      const { t0, gap, notes, strength, fanfareOffsets } = this.clearPulse;
      const age = Math.max(0, now - t0);
      this.clearGlow = strength * (1 - smooth(saturate(age / 280)));
      // playClear strikes its first glass note at +18 ms and resolves at notes * gap.
      const phase = age - 18;
      const note = Math.floor(phase / gap);
      let wave = note >= 0 && note < notes ? 0.52 * Math.exp(-(phase - note * gap) / 22) : 0;
      const tail = age - notes * gap;
      if (tail >= 0) wave += 0.90 * Math.exp(-tail / 88);
      let end = notes * gap + 530;
      for (let i = 0; i < fanfareOffsets.length; i++) {
        const since = age - fanfareOffsets[i];
        const last = i === fanfareOffsets.length - 1;
        end = Math.max(end, fanfareOffsets[i] + 392);
        if (since >= 0) wave += (last ? 0.72 : 0.50) * Math.exp(-since / (last ? 88 : 34));
      }
      this.clearBeat = strength * wave;
      if (age >= end) {
        this.clearPulse = null;
        this.clearBeat = 0;
      }
    }
    _aimBoard() {
      const baseRect = this.baseBoardRect || this.boardRect;
      const framingResult = this.resultInsetBottom > 0.5 || this.resultInsetRight > 0.5;
      if (!this.isPortrait && !this.isShortLandscape && this.h < 800 && this.resultInsetRight > 0.5) {
        const landT = clamp((this.h - 520) / 280, 0, 1);
        const resBlend = saturate(this.resultInsetRight / 180);
        const shortLeft = Math.min(62, this.w * 0.08);
        const baseLeft = baseRect.x - this.fullRect.x;
        const baseRight = baseLeft + baseRect.w;
        const left = lerp(baseLeft, lerp(shortLeft, baseLeft, landT), resBlend);
        const targetTop = lerp(41, baseRect.y - this.fullRect.y, landT);
        const targetBottom = Math.min(this.h - 14, Math.max(baseRect.y + baseRect.h - this.fullRect.y, targetTop + lerp(425, baseRect.h, landT)));
        const top = lerp(baseRect.y - this.fullRect.y, targetTop, resBlend);
        const bottom = lerp(baseRect.y + baseRect.h - this.fullRect.y, targetBottom, resBlend);
        this.boardRect = rect(this.fullRect.x + left, this.fullRect.y + top, Math.max(1, baseRight - left), Math.max(1, bottom - top));
        this.boardViewport = this._framebufferRect(this.boardRect);
      } else if (this.boardRect !== baseRect) {
        this.boardRect = baseRect;
        this.boardViewport = this._framebufferRect(this.boardRect);
      }
      const r = this.boardRect,
        n = this.n;
      const wobble = this.trauma * this.trauma;
      const dx = wobble * Math.sin(this.wobbleTime * 86.3) * 0.07,
        dz = wobble * Math.cos(this.wobbleTime * 93.7) * 0.055;
      const bob = Math.sin(this.bobTime * 0.91) * 0.025 + this.recoil;
      const ty = -0.12 - bob + wobble * 0.048 * Math.sin(this.wobbleTime * 77);
      const shortPlay = this.isShortLandscape && !framingResult;
      let frameW = r.w, frameH = r.h;
      if (framingResult) {
        const right = Math.min(r.x + r.w, this.fullRect.x + this.w - this.resultInsetRight - 14);
        const bottom = Math.min(r.y + r.h, this.fullRect.y + this.h - this.resultInsetBottom - 14);
        frameW = Math.max(80, right - r.x);
        frameH = Math.max(80, bottom - r.y);
      }
      const rightXZ = Math.abs(Math.cos(this.yaw)) + Math.abs(Math.sin(this.yaw));
      const sinPitch = Math.abs(Math.sin(this.pitch)), cosPitch = Math.abs(Math.cos(this.pitch));
      // Project half-extents around the live camera target, including the plinth and shake.
      const spanXZ = (n / 2 + 0.19 + Math.max(Math.abs(dx), Math.abs(dz))) * rightXZ;
      const spanY = Math.max(n / 2 - ty, n / 2 + (shortPlay ? 0.32 : PLINTH_DEPTH) + ty);
      // Short landscape can use the whole projected height by centering the plinth when space is tight.
      const vertical = Math.cos(this.pitch);
      const upExtent = shortPlay ? boardSupport(n, rightXZ * sinPitch, vertical) : 0;
      const downExtent = shortPlay ? boardSupport(n, rightXZ * sinPitch, -vertical) : 0;
      const halfHeight = shortPlay ? (upExtent + downExtent) / 2 : spanXZ * sinPitch + spanY * cosPitch;
      const usableHeight = Math.max(1, frameH - (shortPlay ? 1.25 : 4));
      const maxPixels = Math.min(Math.max(1, frameW - 4) / (2 * spanXZ), usableHeight / (2 * halfHeight));
      let width = Math.SQRT2 * n * 1.24, height = Math.sqrt(3) * n * 1.24;
      const tightW = rightXZ * (n + 0.35) + 0.12;
      const tightH = Math.min(rightXZ * sinPitch * (n + 0.35) + cosPitch * 2 * spanY + 0.32, rightXZ * n * 1.5);
      if (framingResult) {
        // Reserve the plinth diagonal throughout the result orbit, including the edge-on views.
        width = Math.SQRT2 * (n + 0.35) + 0.24;
        height = Math.hypot(n + 0.35, n + 0.56, n + 0.35) + 0.45;
      } else if (shortPlay) {
        width = tightW;
        // Keep a narrow, pitched cage at least two thirds of the viewport height when it fits,
        // and ease smoothly toward the 520px bottom-dock scale above 400px tall.
        height = tightH * (this.h > 400 ? lerp(1, 1.43, saturate((this.h - 400) / 119)) : 1);
      } else if (!this.isPortrait && this.h < 800) {
        const shortBlend = saturate((800 - this.h) / 280);
        width = lerp(width, tightW, shortBlend);
        height = lerp(height, tightH, shortBlend);
      }
      const normalPixels = Math.min(frameW / width, frameH / height, maxPixels);
      const pixels = this.zoom <= 1 ? normalPixels * this.zoom :
        lerp(normalPixels, Math.min(normalPixels * 1.36, maxPixels), saturate((this.zoom - 1) / 0.36));
      let offsetY = (frameH - r.h) / 2;
      if (shortPlay) {
        // Preserve the live camera bob and recoil up to the space left above and below the plinth.
        const centerY = pixels * ((downExtent - upExtent) / 2 + ty * vertical
          - (dx * Math.sin(this.yaw) + dz * Math.cos(this.yaw)) * Math.sin(this.pitch));
        const room = Math.max(0, usableHeight / 2 - halfHeight * pixels);
        offsetY = clamp(centerY, -room, room) - centerY;
      }
      aim(
        this.main,
        r,
        this.yaw,
        this.pitch,
        pixels,
        dx,
        ty,
        dz,
        n * 6, (frameW - r.w) / 2, offsetY
      );
      // These limits are independent of yaw/pitch. In short landscape the widest
      // projected footprint occurs on a diagonal yaw with the cage upright.
      this.orbitFrameW = frameW;
      this.orbitFrameH = frameH;
      this.orbitNominalPixels = shortPlay
        ? Math.min(frameW / (Math.SQRT2 * (n + 0.35) + 0.12),
          frameH / Math.min(Math.min(Math.SQRT2 * (n + 0.35), 2 * spanY) + 0.32, Math.SQRT2 * n * 1.5))
        : Math.min(frameW / width, frameH / height);
      this.shortOrbit = shortPlay;
    }
    _spring(key, velocity, target, frequency, dt) {
      const d = this[key] - this[target],
        v = this[velocity],
        e = Math.exp(-frequency * dt);
      const impulse = v + frequency * d;
      this[key] = this[target] + (d + impulse * dt) * e;
      this[velocity] = (v - impulse * frequency * dt) * e;
    }
    getBoardViewportRect() {
      return { ...this.boardRect };
    }
    get resultInset() {
      return this.resultInsetBottom;
    }
    getProjectedBoardBounds() {
      const { up, right: side, pixels, vp } = this.main, r = this.boardRect;
      const originX = r.cx + vp[12] * r.w / 2, originY = r.cy - vp[13] * r.h / 2;
      const halfWidth = (this.n / 2 + PLINTH_OVERHANG) * (Math.abs(side[0]) + Math.abs(side[2])) * pixels;
      const horizontal = Math.abs(up[0]) + Math.abs(up[2]);
      const left = originX - halfWidth, right = originX + halfWidth;
      const top = originY - boardSupport(this.n, horizontal, up[1]) * pixels;
      const bottom = originY + boardSupport(this.n, horizontal, -up[1]) * pixels;
      return { left, right, top, bottom, width: right - left, height: bottom - top,
        cx: (left + right) / 2, cy: (top + bottom) / 2 };
    }
    getFullOrbitBoardBounds() {
      const r = this.boardRect, w = this.orbitFrameW, h = this.orbitFrameH;
      const [tx, ty, tz] = this.main.target, half = this.n / 2, drift = Math.max(Math.abs(tx), Math.abs(tz));
      const radial = overhang => Math.hypot(half + overhang + Math.abs(tx), half + overhang + Math.abs(tz));
      const radius = radial(PLINTH_OVERHANG), nominal = this.orbitNominalPixels;
      const lowest = PLINTH_TIERS[2][1] + PLINTH_TIERS[2][2] / 2;
      let scale = nominal * this.zoom;
      if (this.shortOrbit) {
        const fit = Math.max(1, h - 1.25) / (this.n + lowest);
        const base = Math.min(nominal, fit);
        scale = this.zoom <= 1 ? base * this.zoom :
          lerp(base, Math.min(base * 1.36, fit), saturate((this.zoom - 1) / 0.36));
      }
      const radiusXZ = this.shortOrbit ? Math.SQRT2 * (half + PLINTH_OVERHANG + drift) : radius;
      const halfW = Math.min(Math.max(1, w - 4) / 2, radiusXZ * scale);
      let halfH;
      if (this.shortOrbit) {
        // Each screen extent is a sum of horizontal and vertical contributions.
        // Its share of the total span cannot exceed the larger axial share.
        const share = Math.max((half + PLINTH_OVERHANG + drift) / (this.n + PLINTH_OVERHANG),
          (half + Math.max(lowest + ty, -ty)) / (this.n + lowest));
        halfH = Math.max(1, h - 1.25) * Math.min(0.5, this.zoom * share);
      } else {
        // A corner's maximum vertical excursion over a full orbit is its distance
        // from the camera target. Each slab has its own footprint and depth.
        let reach = Math.hypot(radial(0), half + Math.abs(ty));
        for (const [overhang, depth, thickness] of PLINTH_TIERS) {
          reach = Math.max(reach, Math.hypot(radial(overhang), Math.abs(half + depth + ty) + thickness / 2));
        }
        reach = Math.max(reach, Math.hypot(radius, half + 0.116 + ty));
        halfH = Math.min(Math.max(1, h - 4) / 2, reach * scale);
      }
      const cx = r.x + w / 2, cy = r.y + h / 2;
      const left = Math.max(r.x, Math.floor(cx - halfW)), right = Math.min(r.x + r.w, Math.ceil(cx + halfW));
      const top = Math.max(r.y, Math.floor(cy - halfH)), bottom = Math.min(r.y + r.h, Math.ceil(cy + halfH));
      return { left, right, top, bottom, cx: (left + right) / 2, cy: (top + bottom) / 2 };
    }
    getLayoutMetrics() {
      return { boardRect: { ...this.boardRect }, dockRect: { ...this.dockRect },
        isPortrait: this.isPortrait, isShortLandscape: this.isShortLandscape };
    }
    getTraySlotRects(count) {
      if (!count) return EMPTY;
      if (this.slotRects.length !== count) {
        const r = this.dockRect,
          gap = Math.min(10, r.w * 0.014);
        const cols = this.isShortLandscape ? (count <= 3 ? 1 : 2) : count;
        const rows = Math.ceil(count / cols);
        const width = (r.w - gap * (cols - 1)) / cols;
        const height = (r.h - gap * (rows - 1)) / rows;
        this.slotRects = Array.from({ length: count }, (_, i) => rect(
          r.x + (i % cols) * (width + gap), r.y + Math.floor(i / cols) * (height + gap), width, height));
      }
      return this.slotRects;
    }
    hitTestTray(clientX, clientY, traySize) {
      return this.getTraySlotRects(traySize).findIndex((r) => inRect(clientX, clientY, r));
    }
    get lastTraySnapshot() {
      return this.trayHistory[this.trayHistory.length - 1];
    }
    _keptTrayMoves(tray, state, now, rects) {
      const progress = progressOf(state.keptAnim, now, 240);
      if (progress === 1) return EMPTY;
      const t = smooth(progress);
      const hop = Math.sin(Math.PI * progress) * Math.min(12, this.dockRect.h * 0.09);
      const moves = [];
      for (const mv of state.keptAnim.moves) {
        const from = rects[mv.from], to = rects[mv.to], piece = mv.piece || tray[mv.to];
        if (!from || !to || !piece || state.drag?.slot === mv.to) continue;
        if (state.returning?.some(f => f.slot === mv.to && f.piece && progressOf(f, now, 190) < 1)) continue;
        const cx = lerp(from.cx, to.cx, t), cy = lerp(from.cy, to.cy, t) - hop;
        const w = lerp(from.w, to.w, t), h = lerp(from.h, to.h, t);
        moves.push({ from: mv.from, to: mv.to, piece, t, rect: rect(cx - w / 2, cy - h / 2, w, h) });
      }
      return moves;
    }
    _hitPiece3D(clientX, clientY, hit) {
      const cells = hit.cells || (hit.piece?.cells ? hit.piece.cells : hit.piece?.shape?.cells);
      const w = hit.w ?? (hit.piece?.cells ? hit.piece.w : hit.piece?.shape?.w);
      const h = hit.h ?? (hit.piece?.cells ? hit.piece.h : hit.piece?.shape?.h);
      const d = hit.d ?? (hit.piece?.cells ? hit.piece.d : hit.piece?.shape?.d);
      if (!cells || !(hit.pixels > 0)) return false;
      const cy = Math.cos(hit.yaw), sy = Math.sin(hit.yaw);
      const cp = Math.cos(hit.pitch), sp = Math.sin(hit.pitch);
      const rx = cy, ry = 0, rz = -sy;
      const ux = -sy * sp, uy = cp, uz = -cy * sp;
      const bx = sy * cp, by = sp, bz = cy * cp;
      const px = (clientX - hit.x) / hit.pixels;
      const py = -(clientY - hit.y) / hit.pixels;
      const Ox = px * rx + py * ux;
      const Oy = px * ry + py * uy - (hit.lift || 0);
      const Oz = px * rz + py * uz;
      const { m00, m01, m02, m10, m11, m12, m20, m21, m22 } = this._quatBasis(hit.q);
      const ox = m00 * Ox + m10 * Oy + m20 * Oz;
      const oy = m01 * Ox + m11 * Oy + m21 * Oz;
      const oz = m02 * Ox + m12 * Oy + m22 * Oz;
      const dx = m00 * bx + m10 * by + m20 * bz;
      const dy = m01 * bx + m11 * by + m21 * bz;
      const dz = m02 * bx + m12 * by + m22 * bz;
      const hw = w * 0.5, hh = h * 0.5, hd = d * 0.5;
      // Match rendered beveled voxel scale (0.959) and bevel radius (0.092 * 0.959).
      const half = 0.4795, radius = 0.088228, flat = half - radius;
      const phi = 0.61803398875;
      for (const [cx, cy0, cz] of cells) {
        const vx = cx + 0.5 - hw, vy = cy0 + 0.5 - hh, vz = cz + 0.5 - hd;
        let tMin = -Infinity, tMax = Infinity;
        if (Math.abs(dx) < 1e-8) { if (Math.abs(ox - vx) > half) continue; }
        else {
          const a = (vx - half - ox) / dx, b = (vx + half - ox) / dx;
          tMin = Math.max(tMin, Math.min(a, b)); tMax = Math.min(tMax, Math.max(a, b));
        }
        if (Math.abs(dy) < 1e-8) { if (Math.abs(oy - vy) > half) continue; }
        else {
          const a = (vy - half - oy) / dy, b = (vy + half - oy) / dy;
          tMin = Math.max(tMin, Math.min(a, b)); tMax = Math.min(tMax, Math.max(a, b));
        }
        if (Math.abs(dz) < 1e-8) { if (Math.abs(oz - vz) > half) continue; }
        else {
          const a = (vz - half - oz) / dz, b = (vz + half - oz) / dz;
          tMin = Math.max(tMin, Math.min(a, b)); tMax = Math.min(tMax, Math.max(a, b));
        }
        if (tMax < tMin) continue;
        // A rounded box is convex, so its SDF along the ray is unimodal on [tMin, tMax].
        const sdAt = t => {
          const qx = Math.max(0, Math.abs(ox + dx * t - vx) - flat);
          const qy = Math.max(0, Math.abs(oy + dy * t - vy) - flat);
          const qz = Math.max(0, Math.abs(oz + dz * t - vz) - flat);
          return Math.hypot(qx, qy, qz) - radius;
        };
        let lo = tMin, hi = tMax;
        let c1 = hi - phi * (hi - lo), c2 = lo + phi * (hi - lo);
        let f1 = sdAt(c1), f2 = sdAt(c2);
        if (f1 <= 0 || f2 <= 0) return true;
        for (let iter = 0; iter < 12; iter++) {
          if (f1 < f2) {
            hi = c2; c2 = c1; f2 = f1;
            c1 = hi - phi * (hi - lo); f1 = sdAt(c1);
            if (f1 <= 0) return true;
          } else {
            lo = c1; c1 = c2; f1 = f2;
            c2 = lo + phi * (hi - lo); f2 = sdAt(c2);
            if (f2 <= 0) return true;
          }
        }
        if (Math.min(f1, f2, sdAt((lo + hi) * 0.5)) <= 0) return true;
      }
      return false;
    }
    _traySnapshotAt(trayLen, eventTimeStamp) {
      const history = this.trayHistory;
      let snapshot = null, hasMatching = false;
      for (let i = history.length - 1; i >= 0; i--) {
        if (history[i].count !== trayLen) continue;
        hasMatching = true;
        if (history[i].t <= eventTimeStamp) {
          snapshot = history[i];
          break;
        }
      }
      return { snapshot, hasMatching };
    }
    getReturningState(flight, now = performance.now(), trayCount = 3) {
      if (!flight?.piece) return null;
      const rects = this.getTraySlotRects(trayCount);
      const to = rects[flight.slot];
      if (!to) return null;
      const t = progressOf(flight, now, 190);
      if (t >= 1) return null;
      const eased = 1 - (1 - t) ** 3;
      const arc = 4 * eased * (1 - eased) * Math.min(25, Math.hypot(to.cx - flight.fromX, to.cy - flight.fromY) * 0.10);
      const x = lerp(flight.fromX, to.cx, eased);
      const y = lerp(flight.fromY, to.cy, eased) - arc;
      const pixels = lerp(this.main.pixels * (flight.fromScale ?? 0.88), this._dockPixels(flight.piece, to), eased);
      const scale = pixels / Math.max(1, this.main.pixels);
      return { x, y, scale, pixels, eased, lift: lerp(flight.fromLift || 0, this._dockBob(flight.slot), eased),
        kept: !!flight.kept, fromSlide: !!flight.fromSlide };
    }
    getPieceScreenTop(piece, x, y, opts = {}) {
      const shape = piece?.cells ? piece : piece?.shape;
      const pixels = opts.pixels > 0 ? opts.pixels
        : opts.scale > 0 ? this.main.pixels * opts.scale
        : opts.rect ? this._dockPixels(piece, opts.rect) : 0;
      if (!shape?.cells || !(pixels > 0) || !Number.isFinite(y)) return y;
      const lift = opts.lift || 0;
      const sy = Math.sin(this.yaw), cy = Math.cos(this.yaw);
      const sp = Math.sin(this.pitch), cp = Math.cos(this.pitch);
      const ux = -sy * sp, uy = cp, uz = -cy * sp;
      const { m00, m01, m02, m10, m11, m12, m20, m21, m22 } = this._quatBasis(
        rotationOffset(opts.rotation, opts.now ?? performance.now()).q
      );
      const halfUp = 0.48 * (
        Math.abs(m00 * ux + m10 * uy + m20 * uz) +
        Math.abs(m01 * ux + m11 * uy + m21 * uz) +
        Math.abs(m02 * ux + m12 * uy + m22 * uz)
      );
      const hw = shape.w * 0.5, hh = shape.h * 0.5, hd = shape.d * 0.5;
      let maxUp = -Infinity;
      for (const p of shape.cells) {
        const cx = p[0] + 0.5 - hw, cy0 = p[1] + 0.5 - hh, cz = p[2] + 0.5 - hd;
        const wx = m00 * cx + m01 * cy0 + m02 * cz;
        const wy = m10 * cx + m11 * cy0 + m12 * cz + lift;
        const wz = m20 * cx + m21 * cy0 + m22 * cz;
        const u = wx * ux + wy * uy + wz * uz + halfUp;
        if (u > maxUp) maxUp = u;
      }
      return maxUp > -Infinity ? y - maxUp * pixels : y;
    }
    getCaughtReturningState(slot, flight, tray, state = {}, eventTimeStamp = performance.now()) {
      if (this.trayHistory.length) {
        const { snapshot } = this._traySnapshotAt(tray.length, eventTimeStamp);
        if (snapshot) {
          for (let i = (snapshot.returningHits || EMPTY).length - 1; i >= 0; i--) {
            const hit = snapshot.returningHits[i];
            const hitSlot = hit.piece ? tray.indexOf(hit.piece) : hit.slot;
            if (hitSlot === slot) return { x: hit.x, y: hit.y, scale: hit.scale, lift: hit.lift, kept: !!hit.kept, fromSlide: !!hit.fromSlide };
          }
          for (let i = (snapshot.keptHits || EMPTY).length - 1; i >= 0; i--) {
            const hit = snapshot.keptHits[i];
            const hitSlot = hit.piece ? tray.indexOf(hit.piece) : hit.slot;
            if (hitSlot === slot && Number.isFinite(hit.x)) {
              return { x: hit.x, y: hit.y, scale: hit.scale, lift: hit.lift, kept: true, fromSlide: true };
            }
          }
          for (let i = (snapshot.slotHits || EMPTY).length - 1; i >= 0; i--) {
            const hit = snapshot.slotHits[i];
            const hitSlot = hit.piece ? tray.indexOf(hit.piece) : hit.slot;
            if (hitSlot === slot && hit.dealT < 1 && Number.isFinite(hit.x)) {
              return { x: hit.x, y: hit.y, scale: hit.scale, lift: hit.lift, dealt: true };
            }
          }
        }
      }
      if (flight) return this.getReturningState(flight, eventTimeStamp, tray.length);
      const rects = this.getTraySlotRects(tray.length);
      const mv = this._keptTrayMoves(tray, state, eventTimeStamp, rects).find(m => m.to === slot);
      if (mv) {
        const pixels = this._dockPixels(mv.piece, mv.rect);
        return {
          x: mv.rect.cx, y: mv.rect.cy,
          scale: pixels / Math.max(1, this.main.pixels),
          lift: lerp(this._dockBob(mv.from), this._dockBob(mv.to), mv.t),
          kept: true, fromSlide: true
        };
      }
      const dealT = dealProgress(state, slot, eventTimeStamp);
      if (dealT > 0 && dealT < 1 && rects[slot] && tray[slot]) {
        const r = rects[slot], piece = tray[slot], ppu = this._dockPixels(piece, r);
        const travel = (1 - dealT) ** 3, pieceScale = 1 - travel * 0.48;
        const pieceLift = this._dockBob(slot) + travel * 1.6;
        return {
          x: r.cx, y: r.cy,
          scale: (ppu * pieceScale) / Math.max(1, this.main.pixels),
          lift: pieceLift / Math.max(0.01, pieceScale),
          dealt: true
        };
      }
      return null;
    }
    hitTestTrayAnimated(clientX, clientY, tray, state = {}, eventTimeStamp = performance.now()) {
      const history = this.trayHistory;
      if (history.length) {
        // Use the last tray frame that had already finished drawing at the event timestamp.
        const { snapshot, hasMatching } = this._traySnapshotAt(tray.length, eventTimeStamp);
        if (hasMatching && !snapshot) return -1;
        if (!snapshot) return -1;
        // Returning pieces use exact 3D voxel silhouette hit testing and can be caught before entering the dock.
        for (let i = (snapshot.returningHits || EMPTY).length - 1; i >= 0; i--) {
          const hit = snapshot.returningHits[i];
          if (this._hitPiece3D(clientX, clientY, hit)) return hit.piece ? tray.indexOf(hit.piece) : hit.slot;
        }
        if (!inRect(clientX, clientY, snapshot.dockRect)) return -1;
        for (const hits of [snapshot.keptHits, snapshot.slotHits]) {
          for (let i = hits.length - 1; i >= 0; i--) {
            const hit = hits[i];
            if (inRect(clientX, clientY, hit.rect)) return hit.piece ? tray.indexOf(hit.piece) : hit.slot;
          }
        }
        return -1;
      }
      const rects = this.getTraySlotRects(tray.length);
      for (const f of state.returning || EMPTY) {
        if (!f.piece || state.drag?.slot === f.slot || !rects[f.slot]) continue;
        const rs = this.getReturningState(f, eventTimeStamp, tray.length);
        if (!rs) continue;
        const hit = { piece: f.piece, x: rs.x, y: rs.y, pixels: rs.pixels, lift: rs.lift,
          q: rotationOffset(state.rotAnims?.[f.slot], eventTimeStamp).q, yaw: this.yaw, pitch: this.pitch };
        if (this._hitPiece3D(clientX, clientY, hit)) return f.slot;
      }
      if (!inRect(clientX, clientY, this.dockRect)) return -1;
      const moves = this._keptTrayMoves(tray, state, eventTimeStamp, rects);
      for (let i = moves.length - 1; i >= 0; i--) {
        if (inRect(clientX, clientY, moves[i].rect)) return moves[i].to;
      }
      return rects.findIndex((r, i) => tray[i] && inRect(clientX, clientY, r) && state.drag?.slot !== i &&
        !moves.some(mv => mv.to === i) && !state.returning?.some(f => f.slot === i && f.piece && progressOf(f, eventTimeStamp, 190) < 1) &&
        dealProgress(state, i, eventTimeStamp) > 0);
    }
    projectGridToScreen(gx, gy, gz, n = this.n) {
      const m = this.main.vp,
        r = this.boardRect,
        a = 0.5 - n * 0.5;
      const x = gx + a,
        y = gy + a,
        z = gz + a;
      const u = m[0] * x + m[4] * y + m[8] * z + m[12],
        v = m[1] * x + m[5] * y + m[9] * z + m[13];
      const depth = m[2] * x + m[6] * y + m[10] * z + m[14];
      return {
        x: r.cx + u * r.w * 0.5,
        y: r.cy - v * r.h * 0.5,
        visible: Math.abs(u) <= 1 && Math.abs(v) <= 1 && Math.abs(depth) <= 1
      };
    }
    getLastRenderedGhostScreenPos(slot) {
      const g = this.lastRenderedGhost;
      if (!g || g.slot !== slot) return null;
      return this.projectGridToScreen(g.x + this.n / 2 - 0.5, g.y + this.n / 2 - 0.5, g.z + this.n / 2 - 0.5, this.n);
    }
    getLastRenderedFloatingPos(slot) {
      if (this.floatingSlot !== slot || !Number.isFinite(this.floatX) || !Number.isFinite(this.floatY)) return null;
      return { x: this.floatX, y: this.floatY, scale: this.floatingScale ?? 0.88, lift: this.floatingLift || 0 };
    }
    clearDragVisuals() {
      this.lastRenderedGhost = null;
      this.ghostMotion = null;
      this.floatingSlot = -1;
    }
    takeGhostMotion(slot, ox, oy, oz, w, h, d, rotAnim, now = performance.now()) {
      const m = this.ghostMotion;
      if (m && m.slot === slot && (!rotAnim || m.t0 === rotAnim.t0)) return { ...m };
      const last = this.lastRenderedGhost;
      if (rotAnim && last && last.slot === slot && Number.isFinite(ox)) {
        const half = this.n * 0.5;
        const tx = ox + w * 0.5 - half, ty = oy + h * 0.5 - half, tz = oz + d * 0.5 - half;
        const end = rotAnim.t0 + (rotAnim.duration || TURN_MS);
        if (now < end) {
          // Defer start to the first rendered frame so pre-frame drops match the held turn pivot.
          return { t0: rotAnim.t0, slot, start: null, end,
            dx: last.x - tx, dy: last.y - ty, dz: last.z - tz };
        }
      }
      return null;
    }
    screenToBoardPlacement(
      clientX,
      clientY,
      shapeLike,
      board,
      n = this.n,
      lockedLayer = -1,
      touchLiftPx = 0,
      prevPlacement = null,
      isolatedPlane = null
    ) {
      const core = root.TBCore;
      const shape = shapeLike?.cells ? shapeLike : shapeLike?.shape;
      if (!core || !shape || !board) return null;
      const fits = core.canPlace || core.previewPlacement;
      if (n !== this.n) this.setBoardSize(n);
      const r = this.boardRect,
        py = clientY - touchLiftPx;
      if (!inRect(clientX, py, r)) return null;
      const c = this.main,
        m = c.vp,
        half = n * 0.5;
      const unit = c.pixels,
        snap = unit * 1.45;
      const w = shape.w,
        h = shape.h,
        d = shape.d;
      const maxX = n - w,
        maxY = n - h,
        maxZ = n - d;
      const plane = isolatedPlane || (lockedLayer >= 0 ? { axis: 'y', index: lockedLayer } : null);
      if (maxX < 0 || maxY < 0 || maxZ < 0 ||
          (plane && (!AXES.includes(plane.axis) || !Number.isInteger(plane.index) || plane.index < 0 || plane.index >= n))) return null;
      let minX = 0,
        endX = maxX,
        minY = 0,
        endY = maxY,
        minZ = 0,
        endZ = maxZ;
      const horizontal = plane?.axis === 'y';
      // Invert the rendered projection, including the results-sheet offset.
      const dx = (clientX - r.cx - m[12] * r.w / 2) / unit;
      const dy = (r.cy - py - m[13] * r.h / 2) / unit;
      const ray = [c.right[0] * dx + c.up[0] * dy, c.up[1] * dy, c.right[2] * dx + c.up[2] * dy];
      const limit = half + 0.08;
      let aimedWallCell = null;
      let edgeAssist = false;
      let edgeOnPlane = false;
      if (plane) {
        const ax = AXES.indexOf(plane.axis);
        const layer = plane.index;
        if (Math.abs(c.back[ax]) <= 0.015) {
          // Edge-on view of the locked slice: verify the ray intersects the cube slab and
          // passes through the slice band, then rank placements in the aimed column by screen distance.
          let enter = -Infinity, exit = Infinity;
          for (let i = 0; i < 3; i++) {
            const direction = -c.back[i];
            if (direction === 0) {
              if (Math.abs(ray[i]) > limit) return null;
              continue;
            }
            const a = (-limit - ray[i]) / direction, b = (limit - ray[i]) / direction;
            enter = Math.max(enter, Math.min(a, b));
            exit = Math.min(exit, Math.max(a, b));
            if (enter > exit) return null;
          }
          const sliceCenter = layer + 0.5 - half;
          const sliceSpan = half * Math.abs(c.back[ax]) + 0.58;
          if (Math.abs(ray[ax] - sliceCenter) > sliceSpan) return null;
          edgeOnPlane = true;
          if (horizontal) {
            minY = endY = layer;
          } else if (plane.axis === 'x') {
            minX = Math.max(0, layer - w + 1);
            endX = Math.min(maxX, layer);
          } else {
            minZ = Math.max(0, layer - d + 1);
            endZ = Math.min(maxZ, layer);
          }
        } else {
          const t = (ray[ax] - (layer + 0.5 - half)) / c.back[ax];
          const hit = ray.map((value, i) => value - t * c.back[i]);
          if (hit.some((value, i) => i !== ax && Math.abs(value) > limit)) return null;
          for (let i = 0; i < 3; i++) hit[i] += half;
          if (horizontal) {
            const ox = Math.round(hit[0] - w / 2), oz = Math.round(hit[2] - d / 2);
            edgeAssist = ox < 0 || ox > maxX || oz < 0 || oz > maxZ;
            const reach = edgeAssist ? 1 : 0;
            minX = Math.max(0, ox - reach);
            endX = Math.min(maxX, ox + reach);
            minZ = Math.max(0, oz - reach);
            endZ = Math.min(maxZ, oz + reach);
            minY = endY = layer;
          } else {
            aimedWallCell = hit.map(Math.floor);
            const [wx, wy, wz] = aimedWallCell;
            minX = Math.max(0, wx - w + 1);
            endX = Math.min(maxX, wx);
            minY = Math.max(0, wy - h + 1);
            endY = Math.min(maxY, wy);
            minZ = Math.max(0, wz - d + 1);
            endZ = Math.min(maxZ, wz);
          }
        }
      } else {
        // The ray origin lies on the projection plane through the world origin.
        // A board hit needs a common depth across all three axis-aligned slabs.
        let enter = -Infinity, exit = Infinity;
        for (let i = 0; i < 3; i++) {
          const direction = -c.back[i];
          if (direction === 0) {
            if (Math.abs(ray[i]) > limit) return null;
            continue;
          }
          const a = (-limit - ray[i]) / direction, b = (limit - ray[i]) / direction;
          enter = Math.max(enter, Math.min(a, b));
          exit = Math.min(exit, Math.max(a, b));
          if (enter > exit) return null;
        }
      }
      let best = Infinity,
        bestLegal = false,
        bestDepth = -Infinity,
        bx = 0,
        by = 0,
        bz = 0;
      for (let oy = minY; oy <= endY; oy++)
        for (let oz = minZ; oz <= endZ; oz++)
          for (let ox = minX; ox <= endX; ox++) {
            let x = ox + w * 0.5 - half,
              y = oy + (horizontal ? 0.5 : h * 0.5) - half,
              z = oz + d * 0.5 - half;
            const depth = x * c.back[0] + y * c.back[1] + z * c.back[2];
            if (aimedWallCell) {
              // Only placements covering the tapped wall cell compete, including
              // pieces anchored on an adjacent layer. Rank their slice footprints.
              let covers = false;
              let sumX = 0, sumY = 0, sumZ = 0, count = 0;
              for (const [cx, cy, cz] of shape.cells) {
                const wx = ox + cx, wy = oy + cy, wz = oz + cz;
                if ((plane.axis === 'x' ? wx : wz) !== plane.index) continue;
                if (wx === aimedWallCell[0] && wy === aimedWallCell[1] && wz === aimedWallCell[2]) covers = true;
                sumX += wx;
                sumY += wy;
                sumZ += wz;
                count++;
              }
              if (!covers) continue;
              x = sumX / count + 0.5 - half;
              y = sumY / count + 0.5 - half;
              z = sumZ / count + 0.5 - half;
            }
            const sx = r.cx + (m[0] * x + m[4] * y + m[8] * z + m[12]) * r.w * 0.5 - clientX;
            const sy = r.cy - (m[1] * x + m[5] * y + m[9] * z + m[13]) * r.h * 0.5 - py;
            if (edgeOnPlane) {
              // Keep edge-on taps strictly inside the aimed column/row (with outer-rim tolerance only
              // when the tap lies outside the cube's projected interior) so a full column reports blocked
              // instead of silently redirecting sideways to a neighboring column.
              const halfLat = 0.5 * (w * Math.abs(c.right[0]) + d * Math.abs(c.right[2]));
              const boardHalfLat = half * (Math.abs(c.right[0]) + Math.abs(c.right[2]));
              const outsideLat = Math.abs(dx) > boardHalfLat;
              const latLimit = (halfLat + (outsideLat ? 0.08 : 0)) * unit;
              if (Math.abs(sx) > latLimit) continue;
              if (!horizontal) {
                const halfVert = 0.5 * (h * Math.abs(c.up[1]) + w * Math.abs(c.up[0]) + d * Math.abs(c.up[2]));
                const boardHalfVert = half * (Math.abs(c.up[1]) + Math.abs(c.up[0]) + Math.abs(c.up[2]));
                const outsideVert = Math.abs(dy) > boardHalfVert;
                const vertLimit = (halfVert + (outsideVert ? 0.08 : 0)) * unit;
                if (Math.abs(sy) > vertLimit) continue;
              }
            }
            const distance = Math.hypot(sx, sy);
            if (distance > snap) continue;
            const legal = !!fits(board, shape, ox, oy, oz, n);
            if (!legal && (!plane || edgeAssist || bestLegal)) continue;
            let score = distance;
            if (!plane) {
              let supported = oy === 0;
              for (let i = 0; !supported && i < shape.cells.length; i++) {
                const p = shape.cells[i],
                  yBelow = oy + p[1] - 1;
                supported = yBelow >= 0 && !!board[(yBelow * n + oz + p[2]) * n + ox + p[0]];
              }
              if (!supported) score += unit * 0.29;
              score -= (unit * 0.085 * depth) / n;
              if (prevPlacement && prevPlacement.ox === ox && prevPlacement.oy === oy && prevPlacement.oz === oz)
                score -= unit * 0.065;
            }
            // Only subpixel projection ties prefer the nearer footprint on a constrained plane.
            const epsilon = plane ? unit * 1e-6 : 0;
            if ((legal && !bestLegal) || score < best - epsilon ||
                (plane && Math.abs(score - best) <= epsilon && depth > bestDepth)) {
              best = score;
              bestLegal = legal;
              bestDepth = depth;
              bx = ox;
              by = oy;
              bz = oz;
            }
          }
      if (best === Infinity) return null;
      const pv = bestLegal ? core.previewPlacement(board, shape, bx, by, bz) : null;
      return pv || plane ? { ox: bx, oy: by, oz: bz, pv, blocked: !pv } : null;
    }
    _cell(cell, n) {
      if (Array.isArray(cell)) return cell;
      if (cell.x !== undefined) return [cell.x, cell.y, cell.z];
      const i = typeof cell === 'number' ? cell : cell.index;
      return [i % n, Math.floor(i / (n * n)), Math.floor(i / n) % n];
    }
    _spark(x, y, z, color, speed, lift, life, size, delay = 0) {
      if (this.sparks.length >= 360) return;
      const theta = range(0, TAU),
        radial = speed * range(0.28, 1);
      this.sparks.push({
        x,
        y,
        z,
        vx: Math.cos(theta) * radial,
        vy: lift + range(-0.16, 0.5) * speed,
        vz: Math.sin(theta) * radial,
        color,
        age: -delay,
        life,
        size
      });
    }
    spawnClearBurst(clearedCells, originGrid, planes, n = this.n, comboStreak = 1, boardCleared = false, fanfareOffsetsMs = null) {
      const o = originGrid || [n / 2, n / 2, n / 2];
      const list = clearedCells || EMPTY;
      const floor = -n / 2,
        boost = 1 + Math.min(5, comboStreak) * 0.075;
      const count = Math.max(2, Math.min(4, Math.floor(260 / Math.max(1, list.length))));
      // Spread the shard budget over the whole blast, including the last plane.
      const stride = Math.max(1, (list.length * count) / 260);
      for (let i = 0; i < list.length; i++) {
        const cell = list[i],
          g = this._cell(cell, n),
          color = colorAt(cell.color);
        const x = g[0] + 0.5 + floor,
          y = g[1] + 0.5 + floor,
          z = g[2] + 0.5 + floor;
        const dx = g[0] + 0.5 - o[0],
          dy = g[1] + 0.5 - o[1],
          dz = g[2] + 0.5 - o[2];
        const distance = Math.hypot(dx, dy, dz),
          delay = distance * 0.022;
        const velocity = (boost * range(1.7, 3.8)) / Math.max(0.7, distance);
        if (this.clearFlashes.length < 125) this.clearFlashes.push({ x, y, z, age: -delay, color });
        const budget = Math.floor(((i + 1) * count) / stride) - Math.floor((i * count) / stride);
        for (let j = 0; j < budget && this.shards.length < 260; j++) {
          this.shards.push({
            x: x + range(-0.26, 0.26),
            y: y + range(-0.22, 0.22),
            z: z + range(-0.26, 0.26),
            vx: dx * velocity + range(-1.3, 1.3),
            vy: dy * velocity * 0.48 + range(1.6, 4.2),
            vz: dz * velocity + range(-1.3, 1.3),
            rx: range(0, TAU),
            ry: range(0, TAU),
            rz: range(0, TAU),
            sx: range(-8, 8),
            sy: range(-8, 8),
            sz: range(-8, 8),
            size: range(0.105, 0.235),
            life: range(0.58, 1.1),
            age: -delay,
            color,
            floor
          });
        }
        this._spark(x, y, z, color, 4.8 * boost, 1.1, range(0.28, 0.65), range(0.09, 0.18), delay);
        this._spark(x, y, z, GOLD, 3.8 * boost, 2.1, range(0.29, 0.72), range(0.04, 0.105), delay);
      }
      let total = 0;
      for (let axis = 0; axis < 3; axis++)
        for (const layer of planes?.[AXES[axis]] || EMPTY) {
          total++;
          const p = layer + 0.5 - n / 2;
          this.rings.push({
            axis,
            x: axis === 0 ? p : 0,
            y: axis === 1 ? p : 0,
            z: axis === 2 ? p : 0,
            age: 0,
            life: 0.79,
            size: n * 1.72,
            color: axis === 1 ? GOLD : axis === 2 ? PALETTE[6] : ICE
          });
        }
      this.pulse = Math.max(this.pulse, total > 1 ? 0.9 : 0.2);
      this.triggerClearPulse(Math.max(1, total), AXES.filter(axis => planes?.[axis]?.length).length || 1,
        comboStreak, boardCleared, fanfareOffsetsMs);
      for (let k = 0; k < 3; k++) this.spillOrigin[k] = o[k] - n / 2;
    }
    spawnPlacePop(placedCells, n = this.n, color = 9) {
      for (const cell of placedCells || EMPTY) {
        const p = this._cell(cell, n),
          x = p[0] + 0.5 - n / 2,
          y = p[1] + 0.88 - n / 2,
          z = p[2] + 0.5 - n / 2;
        for (let i = 0; i < 5; i++)
          this._spark(
            x + range(-0.28, 0.28),
            y,
            z + range(-0.28, 0.28),
            i & 1 ? colorAt(color) : GOLD,
            range(0.45, 1.65),
            1.0,
            range(0.24, 0.48),
            range(0.055, 0.105)
          );
      }
    }
    spawnRecordFireworks(n = this.n) {
      for (let j = 0; j < 3; j++) {
        const x = (j - 1) * n * 0.47,
          y = n * (j === 1 ? 0.59 : 0.31),
          z = (j === 1 ? -0.22 : 0.18) * n;
        this.rings.push({
          axis: j === 1 ? 1 : j === 0 ? 0 : 2,
          x,
          y,
          z,
          age: -j * 0.12,
          life: 1.04,
          size: n * 0.95,
          color: GOLD
        });
        for (let i = 0; i < 33; i++)
          this._spark(
            x,
            y,
            z,
            i % 5 ? GOLD : ICE,
            range(0.6, 3.5),
            range(1.45, 3.85),
            range(0.48, 1.15),
            range(0.055, 0.15),
            j * 0.12
          );
      }
    }
    _advanceParticles(dt) {
      for (let i = this.clearFlashes.length - 1; i >= 0; i--) {
        const f = this.clearFlashes[i];
        f.age += dt;
        if (f.age >= 0.105) {
          this.clearFlashes[i] = this.clearFlashes[this.clearFlashes.length - 1];
          this.clearFlashes.pop();
        }
      }
      const items = this.shards;
      for (let i = items.length - 1; i >= 0; i--) {
        const p = items[i];
        p.age += dt;
        if (p.age >= p.life) {
          items[i] = items[items.length - 1];
          items.pop();
          continue;
        }
        if (p.age < 0) continue;
        const step = Math.min(dt, p.age);
        p.vy -= step * 8.6;
        p.x += p.vx * step;
        p.y += p.vy * step;
        p.z += p.vz * step;
        p.rx += p.sx * step;
        p.ry += p.sy * step;
        p.rz += p.sz * step;
        if (p.y < p.floor + p.size * 0.42 && p.vy < 0) {
          p.y = p.floor + p.size * 0.42;
          p.vy *= -0.39;
          p.vx *= 0.79;
          p.vz *= 0.79;
        }
      }
      for (let i = this.sparks.length - 1; i >= 0; i--) {
        const p = this.sparks[i];
        p.age += dt;
        if (p.age >= p.life) {
          this.sparks[i] = this.sparks[this.sparks.length - 1];
          this.sparks.pop();
          continue;
        }
        if (p.age < 0) continue;
        const step = Math.min(dt, p.age);
        p.x += p.vx * step;
        p.y += p.vy * step;
        p.z += p.vz * step;
        p.vy -= step * 4.8;
      }
      for (let i = this.rings.length - 1; i >= 0; i--) {
        const p = this.rings[i];
        p.age += dt;
        if (p.age >= p.life) {
          this.rings[i] = this.rings[this.rings.length - 1];
          this.rings.pop();
        }
      }
    }
    _collectParticles() {
      const n = this.n,
        t = this.dustPhase;
      for (let i = 0; i < this.dust.length; i++) {
        const d = this.dust[i],
          spin = t * 0.12 + d[3] * TAU;
        const x = d[0] * n + Math.sin(spin) * 0.31,
          y = d[1] * n + Math.sin(t * 0.16 + d[4] * 6) * 0.34,
          z = d[2] * n + Math.cos(spin) * 0.29;
        const alpha = (0.19 + 0.23 * d[4]) * (0.73 + 0.27 * Math.sin(t * 0.36 + i));
        this.points.point(x, y, z, i % 7 ? EDGE : GOLD, alpha, 0.026 + 0.064 * d[3]);
      }
      for (const p of this.sparks) {
        if (p.age < 0) continue;
        const f = 1 - p.age / p.life;
        this.points.point(p.x, p.y, p.z, p.color, Math.min(1, f * 2.7), p.size * (0.45 + 0.7 * f));
      }
      for (const p of this.shards) {
        if (p.age < 0) continue;
        const f = 1 - p.age / p.life,
          size = p.size * smooth(saturate(f * 3));
        this.debrisBatch.voxel(
          p.x,
          p.y,
          p.z,
          size,
          size * 0.8,
          size * 0.9,
          p.color,
          1,
          f * 0.75,
          0.95,
          0,
          p.rx,
          p.ry,
          p.rz
        );
      }
      for (const f of this.clearFlashes) {
        const k = saturate(f.age / 0.105),
          size = 0.966 * (1 - smooth(k));
        this.solid.voxel(f.x, f.y, f.z, size, size, size, f.color, 1, 1.35 + k * 0.7);
      }
    }
    _framebufferRect(r) {
      const full = this.fullRect;
      const dx = this.canvas.width / full.w,
        dy = this.canvas.height / full.h;
      const x = Math.round((r.x - full.x) * dx),
        right = Math.round((r.x + r.w - full.x) * dx);
      const top = Math.round((r.y - full.y) * dy),
        bottom = Math.round((r.y + r.h - full.y) * dy);
      return rect(x, this.canvas.height - bottom, right - x, bottom - top);
    }
    _viewport(r, scissor = false) {
      const { x, y, w, h } = r === this.boardRect ? this.boardViewport : this._framebufferRect(r);
      this.gl.viewport(x, y, w, h);
      if (scissor) this.gl.scissor(x, y, w, h);
    }
    _voxels(batch, cam) {
      if (!batch.count) return;
      const gl = this.gl,
        p = this.programs.voxel;
      gl.useProgram(p.id);
      gl.uniformMatrix4fv(p.uVP, false, cam.vp);
      gl.uniform3fv(p.uView, cam.back);
      gl.uniform3fv(p.uSpillOrigin, this.spillOrigin);
      gl.uniform1f(p.uClearGlow, cam === this.mini ? 0 : this.clearGlow);
      gl.bindVertexArray(this.cubeVAO);
      this._upload(this.voxelBuffer, batch);
      gl.enable(gl.CULL_FACE);
      gl.drawElementsInstanced(gl.TRIANGLES, this.cubeIndices, gl.UNSIGNED_SHORT, 0, batch.count);
      gl.disable(gl.CULL_FACE);
    }
    _drawLines(cam, r) {
      if (!this.lines.count) return;
      const gl = this.gl,
        p = this.programs.line;
      gl.useProgram(p.id);
      gl.uniformMatrix4fv(p.uVP, false, cam.vp);
      gl.uniform2f(p.uSize, r.w, r.h);
      gl.bindVertexArray(this.lineVAO);
      this._upload(this.lineBuffer, this.lines);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.lines.count);
    }
    _drawPoints(cam, batch = this.points) {
      if (!batch.count) return;
      const gl = this.gl,
        p = this.programs.point;
      gl.useProgram(p.id);
      gl.uniformMatrix4fv(p.uVP, false, cam.vp);
      gl.uniform1f(p.uPixels, cam.pixels * this.dpr);
      gl.bindVertexArray(this.pointVAO);
      this._upload(this.pointBuffer, batch);
      gl.drawArrays(gl.POINTS, 0, batch.count);
    }
    _plane(cam, kind, axis, x, y, z, width, height, color, alpha, cells = 1) {
      const gl = this.gl,
        p = this.programs.plane;
      gl.useProgram(p.id);
      gl.bindVertexArray(this.emptyVAO);
      gl.uniformMatrix4fv(p.uVP, false, cam.vp);
      gl.uniform3f(p.uCenter, x, y, z);
      gl.uniform2f(p.uExtent, width, height);
      gl.uniform1i(p.uAxis, axis);
      gl.uniform1i(p.uKind, kind);
      gl.uniform1f(p.uCells, cells);
      gl.uniform1f(p.uTime, this.time);
      if (kind === 0 && this.floorDirty) {
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, this.floorTex);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 8, 8, gl.RGBA, gl.FLOAT, this.floorColor);
        gl.activeTexture(gl.TEXTURE0);
        this.floorDirty = false;
      }
      gl.uniform3fv(p.uColor, color);
      gl.uniform1f(p.uAlpha, alpha);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    _sliceFrame(axis, p, size, color, alpha, width, brackets = false) {
      const edge = (u, v, s, t) => {
        if (axis === 0) this.lines.line(p, v, u, p, t, s, color, alpha, width);
        else if (axis === 1) this.lines.line(u, p, v, s, p, t, color, alpha, width);
        else this.lines.line(u, v, p, s, t, p, color, alpha, width);
      };
      for (const sign of [-1, 1]) {
        const q = size * sign;
        if (brackets) {
          for (const side of [-1, 1]) {
            const end = size * side, tip = (size - 0.58) * side;
            edge(q, end, q, tip);
            edge(end, q, tip, q);
          }
        } else {
          edge(q, -size, q, size);
          edge(-size, q, size, q);
        }
      }
    }
    _cellCorners(x, y, z, radius, length, color, alpha, width) {
      for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
        const a = x + sx * radius, b = y + sy * radius, c = z + sz * radius;
        this.lines.line(a, b, c, a - sx * length, b, c, color, alpha, width);
        this.lines.line(a, b, c, a, b - sy * length, c, color, alpha, width);
        this.lines.line(a, b, c, a, b, c - sz * length, color, alpha, width);
      }
    }
    _architecture() {
      const n = this.n,
        b = n / 2,
        low = -b;
      const floorVis = smooth(saturate((this.main.back[1] + 0.02) / 0.2));
      for (let i = 0; i < PLINTH_TIERS.length; i++) {
        const [overhang, depth, thickness] = PLINTH_TIERS[i], width = n + 2 * overhang;
        const tint = i === 1 ? SLATE : BASE;
        if (floorVis >= 0.98) {
          this.solid.voxel(0, low - depth, 0, width, thickness, width, tint);
        } else if (floorVis > 0.02 && i < 2) {
          this.plinthGlass.voxel(0, low - depth, 0, width, thickness, width, tint, floorVis * 0.72,
            i === 1 ? 0.04 : 0.02, 1, 0.5);
        }
      }
      const light = saturate(this.clearGlow * 0.70 + this.clearBeat * 0.72);
      const accent = colorMix(this.mixColor, ICE, GOLD, Math.max(this.combo * 0.77, light));
      const pillar = colorMix(this.pillarColor, EDGE, accent, light);
      if (floorVis > 0.05) {
        this._sliceFrame(1, low - 0.116, b + PLINTH_OVERHANG, accent, saturate(0.62 + 0.24 * this.combo + light * 0.37) * floorVis, 1.45 + light);
        this._sliceFrame(1, low - 0.226, b + 0.115, EDGE, 0.29 * floorVis, 0.85);
      }
      this._sliceFrame(1, b, b, EDGE, 0.47, 1.0);
      this._sliceFrame(1, low + 0.002, b, accent, 0.7 + 0.20 * light, 1.25 + 0.8 * light);
      const backX = this.main.back[0] >= 0 ? -b : b,
        backZ = this.main.back[2] >= 0 ? -b : b;
      for (let i = 1; i < n; i++) {
        const c = i - b;
        this.lines.line(backX, low, c, backX, b, c, EDGE, 0.075, 0.65);
        this.lines.line(c, low, backZ, c, b, backZ, EDGE, 0.075, 0.65);
        this.lines.line(backX, c, -b, backX, c, b, EDGE, 0.115, 0.7);
        this.lines.line(-b, c, backZ, b, c, backZ, EDGE, 0.115, 0.7);
      }
      for (const x of [-b, b])
        for (const z of [-b, b]) {
          const sideX = Math.sign(x),
            sideZ = Math.sign(z);
          this.lines.line(x, low, z, x, b, z, pillar, 0.58 + 0.37 * light, 1.0 + 1.2 * light);
          // Lit sockets, measuring marks and short metal corner caps on the glass.
          this.solid.voxel(x, low + 0.045, z, 0.078, 0.135, 0.078, accent, 1, 0.48);
          this.lines.line(x, low, z, x, low + 0.34, z, accent, 0.95, 2.15);
          this.lines.line(x, b, z, x, b - 0.17, z, ICE, 0.88, 1.6);
          this.lines.line(x, b, z, x - sideX * 0.19, b, z, ICE, 0.89, 1.55);
          this.lines.line(x, b, z, x, b, z - sideZ * 0.19, ICE, 0.89, 1.55);
          for (let j = 1; j < n; j++) {
            this.lines.line(x, low + j, z, x - sideX * 0.08, low + j, z, EDGE, 0.65, 1.08);
          }
        }
    }
    _updateAO(board) {
      const n = this.n;
      let dirty = this.aoDirty;
      for (let i = 0; !dirty && i < board.length; i++) if (board[i] !== this.lastBoard[i]) dirty = true;
      if (!dirty) return;
      this.lastBoard.set(board);
      this.aoDirty = false;
      this.floorLayer.fill(-1);
      this.floorColor.fill(0);
      this.floorDirty = true;
      for (let y = 0; y < n; y++)
        for (let z = 0; z < n; z++)
          for (let x = 0; x < n; x++) {
            const i = (y * n + z) * n + x;
            if (!board[i]) continue;
            const tile = z * 8 + x;
            if (x < 8 && z < 8 && this.floorLayer[tile] === -1) {
              this.floorLayer[tile] = y;
              this.floorColor[tile * 4 + 3] = 1 / (1 + y * 0.95);
            }
            let ao = y === 0 ? 0.91 : 1;
            let neighbors = 0;
            for (const v of NEIGHBORS) {
              const xx = x + v[0],
                yy = y + v[1],
                zz = z + v[2];
              if (xx >= 0 && yy >= 0 && zz >= 0 && xx < n && yy < n && zz < n && board[(yy * n + zz) * n + xx]) {
                ao -= v[3];
                neighbors |= v[4];
              }
            }
            this.ao[i] = Math.max(0.52, ao);
            this.faceNeighbors[i] = neighbors;
          }
    }
    _quatBasis(rotation) {
      const [qx, qy, qz, qw] = rotation;
      const xx = 2 * qx * qx, yy = 2 * qy * qy, zz = 2 * qz * qz;
      const xy = 2 * qx * qy, xz = 2 * qx * qz, yz = 2 * qy * qz;
      const wx = 2 * qw * qx, wy = 2 * qw * qy, wz = 2 * qw * qz;
      const m00 = 1 - (yy + zz), m01 = xy - wz, m02 = xz + wy;
      const m10 = xy + wz, m11 = 1 - (xx + zz), m12 = yz - wx;
      const m20 = xz - wy, m21 = yz + wx, m22 = 1 - (xx + yy);
      // voxelVS applies X, then Y, then Z. At a Y pole only the combined X/Z turn is observable.
      const cosY = Math.hypot(m00, m10);
      const rx = cosY > 1e-8 ? Math.atan2(m21, m22) : 0;
      const ry = Math.atan2(-m20, cosY);
      const rz = cosY > 1e-8 ? Math.atan2(m10, m00) : Math.atan2(-m01, m11);
      return { m00, m01, m02, m10, m11, m12, m20, m21, m22, rx, ry, rz };
    }
    _placementPose(fx, now) {
      if (!fx?.cells) return null;
      const rot = fx.rotAnim ? rotationOffset(fx.rotAnim, now) : null;
      const turning = !!rot && Math.abs(rot.angle) > 1e-7;
      const t = progressOf(fx, now, 140);
      if (t >= 1 && !turning) return null;
      const n = this.n, half = n * 0.5, ids = new Set();
      let minX = n, maxX = -1, minY = n, maxY = -1, minZ = n, maxZ = -1;
      for (const cell of fx.cells) {
        const [x, y, z] = this._cell(cell, n);
        ids.add((y * n + z) * n + x);
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
        minZ = Math.min(minZ, z);
        maxZ = Math.max(maxZ, z);
      }
      const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + maxZ) / 2;
      let px = cx + 0.5 - half, py = cy + 0.5 - half, pz = cz + 0.5 - half;
      const m = fx.ghostMotion;
      if (m && now < m.end) {
        if (m.start === null) m.start = Math.max(now, m.t0);
        const rem = m.end > m.start ? saturate((m.end - now) / (m.end - m.start)) ** 3 : 0;
        px += m.dx * rem;
        py += m.dy * rem;
        pz += m.dz * rem;
      }
      const contact = smooth(saturate((t - 0.39) / 0.19)) * (1 - smooth(saturate((t - 0.58) / 0.42)));
      const hadTurn = !!fx.rotAnim;
      return {
        ids, cx, cy, base: minY - 0.5, cz, px, py, pz,
        basis: turning ? this._quatBasis(rot.q) : null,
        lift: hadTurn ? 0 : 0.20 * (1 - smooth(saturate(t / 0.58))),
        sy: turning ? 1 : 1 - 0.11 * contact,
        sxz: turning ? 1 : 1 + 0.06 * contact,
        flash: 0.45 * contact
      };
    }
    _ghostCenter(ghost, shape, slot, rotation, now) {
      const { ox, oy, oz } = ghost, half = this.n / 2;
      let x = ox + shape.w / 2 - half, y = oy + shape.h / 2 - half, z = oz + shape.d / 2 - half;
      const last = this.lastRenderedGhost;
      const end = rotation && rotation.t0 + (rotation.duration || TURN_MS);
      if (!rotation || now >= end) {
        this.ghostMotion = null;
      } else if (last && rotation.t0 !== last.rotationT0) {
        // The input can arrive between display frames. Start exactly at the last
        // displayed pivot and finish on the same frame as the quaternion turn.
        this.ghostMotion = { t0: rotation.t0, slot, start: Math.max(now, rotation.t0), end,
          dx: last.x - x, dy: last.y - y, dz: last.z - z };
      }
      const motion = this.ghostMotion;
      if (motion) {
        const remaining = saturate((motion.end - now) / (motion.end - motion.start)) ** 3;
        x += motion.dx * remaining;
        y += motion.dy * remaining;
        z += motion.dz * remaining;
      }
      this.lastRenderedGhost = { slot, rotationT0: rotation?.t0, ox, oy, oz, x, y, z };
      return this.lastRenderedGhost;
    }
    _board(board, state, ghost, piece, dt, now) {
      const n = this.n,
        half = n * 0.5,
        cam = this.main,
        gl = this.gl;
      const shape = piece?.cells ? piece : piece?.shape;
      const blocked = !!state.blockedGhost;
      const color = blocked ? CORAL : colorAt(ghost?.color || piece?.color);
      const planes = ghost?.planes || ghost?.pv || ghost;
      const lineSet = ghost?.lineSet || ghost?.lineCells || ghost?.pv?.cells;
      const isolated = state.isolatedPlane;
      const axis = isolated ? AXES.indexOf(isolated.axis) : 1;
      const slice = isolated?.index ?? state.lockedLayer ?? -1;
      const active = slice >= 0 ? slice : ghost?.oy;
      const ghostMax = ghost && shape ? ghost.oy + shape.h - 1 : -1;
      const ghostMin = ghost && shape ? ghost.oy : -1;
      const fromBelow = cam.back[1] < -0.05;
      const floorVis = smooth(saturate((cam.back[1] + 0.02) / 0.2));
      const pulse = 0.5 + 0.5 * Math.sin(this.time * 5.4);
      const poseByCell = new Map();
      const fxList = Array.isArray(state.placeFx) ? state.placeFx : (state.placeFx ? [state.placeFx] : EMPTY);
      for (const fx of fxList) {
        const p = this._placementPose(fx, now);
        if (p) for (const id of p.ids) poseByCell.set(id, p);
      }
      const slot = state.drag?.slot ?? state.selectedSlot;
      const rotation = state.rotAnims?.[slot];
      const offset = rotationOffset(rotation, now);
      this._updateAO(board);
      this.solid.count = this.glass.count = this.ghostBatch.count = this.lines.count = this.points.count = 0;
      this.debrisBatch.count = 0;
      this.plinthGlass.count = 0;
      this.columns.fill(0);
      this.glassOrder.length = 0;
      this._architecture();
      if (!ghost || !shape || this.lastRenderedGhost?.slot !== slot) this.ghostMotion = this.lastRenderedGhost = null;
      if (ghost && shape) {
        const { x, y, z } = this._ghostCenter(ghost, shape, slot, rotation, now);
        this._piece(shape, color, 1, y, offset.q, (blocked ? 1.0 : 0.72) + pulse * 0.26,
          { batch: this.ghostBatch, x, z, glass: blocked ? 0.90 : 0.75 });
        for (const cell of shape.cells) {
          const x = cell[0] + ghost.ox,
            y = cell[1] + ghost.oy,
            z = cell[2] + ghost.oz;
          this.columns[z * n + x] = 1;
          let support = y - 1;
          while (support >= 0 && !board[(support * n + z) * n + x]) support--;
          if (support + 1 < y)
            this.lines.line(
              x + 0.5 - half,
              support + 1.01 - half,
              z + 0.5 - half,
              x + 0.5 - half,
              y - half,
              z + 0.5 - half,
              color,
              0.74,
              1
            );
        }
      }
      const k = 1 - Math.exp(-dt * 17),
        planeCount = (planes?.x?.length || 0) + (planes?.y?.length || 0) + (planes?.z?.length || 0);
      const emitCell = (i, x, y, z, cut) => {
        const hot = planeCount > 0 && (lineSet?.has ? lineSet.has(i) : lineSet?.includes(i));
        const base = colorAt(board[i]);
        let tint = hot ? color : base;
        let light = hot ? 0.7 + pulse * 0.78 : 0.025;
        let sxz = 1, sy = 1;
        if (state.overT0 > 0) {
          const aged = saturate((now - state.overT0 - (y * n * 0.44 + x * 0.34 + z * 0.48) * 40) / 360);
          tint = colorMix(this.mixColor, tint, STONE, smooth(aged));
        }
        const tile = z * 8 + x;
        if (x < 8 && z < 8 && this.floorLayer[tile] === y) {
          const reflection = state.overT0 > 0 ? tint : base;
          for (let k = 0; k < 3; k++) {
            const channel = tile * 4 + k, value = Math.fround(reflection[k]);
            if (this.floorColor[channel] === value) continue;
            this.floorColor[channel] = value;
            this.floorDirty = true;
          }
        }
        let vx = x + 0.5 - half, vy = y + 0.5 - half, vz = z + 0.5 - half;
        let rx = 0, ry = 0, rz = 0;
        const pose = poseByCell.get(i);
        if (pose) {
          sxz = pose.sxz;
          sy = pose.sy;
          if (pose.basis) {
            const b = pose.basis;
            const lx = x - pose.cx, ly = y - pose.cy, lz = z - pose.cz;
            vx = b.m00 * lx + b.m01 * ly + b.m02 * lz + pose.px;
            vy = b.m10 * lx + b.m11 * ly + b.m12 * lz + pose.py;
            vz = b.m20 * lx + b.m21 * ly + b.m22 * lz + pose.pz;
            rx = b.rx; ry = b.ry; rz = b.rz;
          } else {
            vx = pose.cx + (x - pose.cx) * sxz + 0.5 - half;
            vy = pose.base + (y - pose.base) * sy + pose.lift + 0.5 - half;
            vz = pose.cz + (z - pose.cz) * sxz + 0.5 - half;
          }
          tint = colorMix(this.mixColor, tint, GOLD, pose.flash * 0.48);
          light += pose.flash;
        }
        const batch = cut ? this.glass : this.solid;
        batch.voxel(vx, vy, vz, 0.966 * sxz, 0.966 * sy,
          0.966 * sxz, tint, 1 - cut * 0.84, light, this.ao[i], cut, rx, ry, rz, this.faceNeighbors[i]);
      };
      const stoneSweep = state.overT0 > 0 && now >= state.overT0;
      if (stoneSweep) this.cutaway.fill(0);
      for (let y = 0; y < n; y++)
        for (let z = 0; z < n; z++)
          for (let x = 0; x < n; x++) {
            const i = (y * n + z) * n + x,
              id = board[i];
            if (!id) {
              this.cutaway[i] = 0;
              continue;
            }
            const coordinate = axis === 0 ? x : axis === 1 ? y : z;
            const fade =
              slice >= 0
                ? (cam.back[axis] >= 0 ? coordinate > slice : coordinate < slice)
                : fromBelow
                  ? ghostMin >= 0 && y < ghostMin && !!this.columns[z * n + x]
                  : ghostMax >= 0 && y > ghostMax && !!this.columns[z * n + x];
            let cut = stoneSweep ? 0 : lerp(this.cutaway[i], fade ? 1 : 0, k);
            if (cut < 0.008) cut = 0;
            this.cutaway[i] = cut;
            if (cut > 0) {
              this.glassOrder.push(i);
              continue;
            }
            emitCell(i, x, y, z, 0);
          }
      // Only cutaway cells need sorting. Cached basis vectors match the projection.
      const back = cam.back;
      if (this.glassOrder.length > 1) {
        const depth = (i) =>
          (i % n) * back[0] + Math.floor(i / (n * n)) * back[1] + (Math.floor(i / n) % n) * back[2];
        this.glassOrder.sort((a, b) => depth(a) - depth(b));
      }
      for (const i of this.glassOrder) {
        const x = i % n,
          y = Math.floor(i / (n * n)),
          z = Math.floor(i / n) % n;
        emitCell(i, x, y, z, this.cutaway[i]);
      }
      this._collectParticles();
      this._viewport(this.boardRect);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
      this._voxels(this.solid, cam);
      if (floorVis >= 0.98) {
        this._plane(cam, 0, 1, 0, -half - 0.004, 0, n, n, ICE, 1, n);
      }
      gl.depthMask(false);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      if (floorVis < 0.98) {
        if (floorVis > 0.02) this._plane(cam, 0, 1, 0, -half - 0.004, 0, n, n, ICE, floorVis, n);
        this._plane(cam, 6, 1, 0, -half - 0.002, 0, n, n, ICE, 0.19 * (1 - floorVis * 0.65), n);
      }
      const q = active - half + 0.5;
      if (active >= 0) this._plane(cam, 1, axis, axis === 0 ? q : 0, axis === 1 ? q : 0,
        axis === 2 ? q : 0, n, n, ghost ? color : ICE, 0.64, n);
      if (ghost && shape) {
        const wallX = cam.back[0] >= 0 ? -half : half,
          wallZ = cam.back[2] >= 0 ? -half : half;
        if (blocked) gl.disable(gl.DEPTH_TEST);
        for (let i = 0; i < this.columns.length; i++)
          if (this.columns[i]) {
            const x = (i % n) + 0.5 - half,
              z = Math.floor(i / n) + 0.5 - half;
            this._plane(cam, 3, 1, x, -half + 0.002, z, 0.93, 0.93, color, 0.84);
          }
        for (const c of shape.cells) {
          const x = ghost.ox + c[0] + 0.5 - half,
            y = ghost.oy + c[1] + 0.5 - half,
            z = ghost.oz + c[2] + 0.5 - half;
          this._plane(cam, 3, 0, wallX, y, z, 0.92, 0.92, color, blocked ? 0.44 : 0.18);
          this._plane(cam, 3, 2, x, y, wallZ, 0.92, 0.92, color, blocked ? 0.44 : 0.18);
        }
        if (blocked) gl.enable(gl.DEPTH_TEST);
        for (let axis = 0; axis < 3; axis++)
          for (const layer of planes?.[AXES[axis]] || EMPTY) {
            const q = layer + 0.5 - half;
            this._plane(
              cam,
              2,
              axis,
              axis === 0 ? q : 0,
              axis === 1 ? q : 0,
              axis === 2 ? q : 0,
              n,
              n,
              color,
              0.67 + pulse * 0.22,
              n
            );
          }
      }
      this._drawLines(cam, this.boardRect);
      this._voxels(this.plinthGlass, cam);
      this._voxels(this.glass, cam);
      if (this.ghostBatch.count) {
        // A faint occluded silhouette keeps a buried target readable through its front neighbor.
        gl.depthFunc(gl.GREATER);
        for (let j = 12; j < this.ghostBatch.count * VOXEL_STRIDE; j += VOXEL_STRIDE) this.ghostBatch.data[j] = blocked ? 0.24 : 0.12;
        this._voxels(this.ghostBatch, cam);
        gl.depthFunc(gl.LEQUAL);
        for (let j = 12; j < this.ghostBatch.count * VOXEL_STRIDE; j += VOXEL_STRIDE) this.ghostBatch.data[j] = blocked ? 0.29 : 0.55;
        this._voxels(this.ghostBatch, cam);
      }
      this.lines.count = 0;
      this.markers.count = 0;
      const marked = state.nearPlanes?.length ? new Set() : null;
      const markerAlpha = 0.88 + pulse * 0.12;
      for (const near of state.nearPlanes || EMPTY) {
        if (near.missing > 2 || near.missing < 1) continue;
        this._sliceFrame(AXES.indexOf(near.axis), near.index - half + 0.5, half + 0.034,
          GOLD, 0.42 + pulse * 0.14, 1.35, true);
        for (const cell of near.missingCells || EMPTY) {
          const [x, y, z] = this._cell(cell, n);
          const index = (y * n + z) * n + x;
          if (marked.has(index)) continue;
          marked.add(index);
          const cx = x + 0.5 - half, cy = y + 0.5 - half, cz = z + 0.5 - half;
          this.markers.point(cx, cy, cz, BASE, 0.50, 0.56);
          this.markers.point(cx, cy, cz, GOLD, markerAlpha, 0.44);
          this.markers.point(cx, cy, cz, GOLD_CORE, markerAlpha, 0.22);
        }
      }
      if (active >= 0) this._sliceFrame(axis, q, half + 0.016, ghost ? color : ICE, 0.94, 1.8);
      if (ghost && shape && blocked) {
        for (const [x, y, z] of shape.cells) {
          const cx = ghost.ox + x + 0.5 - half, cy = ghost.oy + y + 0.5 - half, cz = ghost.oz + z + 0.5 - half;
          this._cellCorners(cx, cy, cz, 0.487, 0.24, CORAL, 0.76 + pulse * 0.22, 1.7);
        }
      }
      if (this.markers.count) {
        // Simple center beacons: softer when occluded behind blocks, brighter when directly visible.
        gl.depthFunc(gl.GREATER);
        for (let j = 6; j < this.markers.count * 8; j += 8) this.markers.data[j] *= 0.72;
        this._drawPoints(cam, this.markers);
        gl.depthFunc(gl.LEQUAL);
        for (let j = 6; j < this.markers.count * 8; j += 8) this.markers.data[j] /= 0.72;
        this._drawPoints(cam, this.markers);
      }
      // Draw the small guides last so occupied front cells cannot hide the target.
      gl.disable(gl.DEPTH_TEST);
      this._drawLines(cam, this.boardRect);
    }
    _effects() {
      const gl = this.gl, cam = this.fxCam, viewport = this.boardViewport;
      const { width, height } = this.canvas;
      // Extend the orthographic projection from the actual device-pixel viewport.
      // The board's framing offsets and depth values survive fractional DPR and resizing.
      cam.vp.set(this.main.vp);
      cam.pixels = this.main.pixels;
      for (let i = 0; i < 16; i += 4) {
        cam.vp[i] *= viewport.w / width;
        cam.vp[i + 1] *= viewport.h / height;
      }
      cam.vp[12] += 2 * viewport.cx / width - 1;
      cam.vp[13] += 2 * viewport.cy / height - 1;
      this._viewport(this.fullRect);
      gl.enable(gl.DEPTH_TEST);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
      this._voxels(this.debrisBatch, cam);
      gl.depthMask(false);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
      for (const ring of this.rings) {
        if (ring.age < 0) continue;
        const k = saturate(ring.age / ring.life),
          extent = ring.size * (0.12 + 1.15 * (1 - (1 - k) ** 2));
        this._plane(cam, 4, ring.axis, ring.x, ring.y, ring.z, extent, extent, ring.color, (1 - k) ** 1.4);
      }
      this._drawPoints(cam);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    }
    _piece(piece, color, scale, lift, rotation, light, ghostPose) {
      const shape = piece.cells ? piece : piece.shape;
      if (!shape?.cells) return;
      const { m00, m01, m02, m10, m11, m12, m20, m21, m22, rx, ry, rz } = this._quatBasis(rotation);
      const contacts = pieceContacts(shape.cells);
      for (let i = 0; i < shape.cells.length; i++) {
        const p = shape.cells[i], { ao, neighbors } = contacts[i];
        const x = (p[0] + 0.5 - shape.w * 0.5) * scale,
          y = (p[1] + 0.5 - shape.h * 0.5) * scale,
          z = (p[2] + 0.5 - shape.d * 0.5) * scale;
        const batch = ghostPose?.batch || this.solid;
        batch.voxel(
          m00 * x + m01 * y + m02 * z + (ghostPose?.x || 0),
          m10 * x + m11 * y + m12 * z + lift,
          m20 * x + m21 * y + m22 * z + (ghostPose?.z || 0),
          scale * 0.959,
          scale * 0.959,
          scale * 0.959,
          color,
          1,
          light,
          ao,
          ghostPose?.glass || 0,
          rx,
          ry,
          rz,
          neighbors
        );
      }
    }
    _dockPixels(piece, r) {
      const { w, h, d } = piece.cells ? piece : piece.shape;
      const bound = Math.hypot(w, h, d);
      return Math.min(r.w / (Math.max(3.55, bound) * 1.23), r.h / (Math.max(3.75, bound) * 1.3), 36);
    }
    _dockBob(slot) {
      return (this.slotLift[slot] || 0) * (0.16 + 0.07 * Math.sin(this.time * 1.8 + slot));
    }
    getDockBob(slot) {
      return this._dockBob(slot);
    }
    _movingPiece(r, piece, x, y, pixels, rotation, now, tint, lift, light) {
      const gl = this.gl;
      aim(this.mini, r, this.yaw, this.pitch, pixels, 0, 0, 0, 24, x - r.cx, y - r.cy);
      gl.depthMask(true);
      gl.enable(gl.DEPTH_TEST);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.disable(gl.BLEND);
      this.solid.count = 0;
      this._piece(piece, tint, 1, lift, rotationOffset(rotation, now).q, light);
      this._voxels(this.solid, this.mini);
    }
    _dock(tray, state, now, dt) {
      const rects = this.getTraySlotRects(tray.length),
        gl = this.gl,
        cam = this.mini;
      const returns = state.returning || EMPTY;
      const moves = this._keptTrayMoves(tray, state, now, rects);
      const flying = returns.filter(f => rects[f.slot] && f.piece && progressOf(f, now, 190) < 1);
      const snapshot = { count: tray.length, dockRect: this.dockRect, returningHits: [], keptHits: [], slotHits: [] };
      gl.enable(gl.SCISSOR_TEST);
      for (let i = 0; i < tray.length; i++) {
        const r = rects[i],
          piece = tray[i];
        const selected = state.selectedSlot === i,
          hovered = state.hoverSlot === i;
        const target = selected ? 1 : hovered ? 0.64 : 0;
        const returning = flying.some(f => f.slot === i);
        const lift = this.slotLift[i] = returning ? 0 : lerp(this.slotLift[i] || 0, target, 1 - Math.exp(-dt * 14));
        const tint = piece ? colorAt(piece.color) : EDGE;
        this._viewport(r, true);
        gl.depthMask(true);
        gl.clear(gl.DEPTH_BUFFER_BIT);
        gl.disable(gl.DEPTH_TEST);
        gl.enable(gl.BLEND);
        const panel = this.programs.panel;
        gl.useProgram(panel.id);
        gl.bindVertexArray(this.emptyVAO);
        gl.uniform2f(panel.uSize, r.w, r.h);
        gl.uniform3fv(panel.uColor, tint);
        gl.uniform1f(panel.uLift, lift);
        gl.uniform1f(panel.uEmpty, piece ? 0 : 1);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        if (!piece || state.drag?.slot === i || returning ||
            moves.some(mv => mv.to === i)) continue;
        const shape = piece.cells ? piece : piece.shape;
        if (!shape?.cells) continue;
        const offset = rotationOffset(state.rotAnims?.[i], now);
        const dealT = dealProgress(state, i, now);
        if (dealT === 0) continue;
        const ppu = this._dockPixels(piece, r);
        aim(cam, r, this.yaw, this.pitch, ppu, 0, 0, 0, 24);
        gl.enable(gl.DEPTH_TEST);
        gl.depthMask(false);
        const padY = -shape.h / 2 - 0.045;
        const padAlpha = smooth(saturate(Math.abs(Math.sin(this.pitch)) / 0.15));
        if (padAlpha > 0.02) {
          this._plane(cam, 5, 1, 0, padY, 0, (r.w * 0.84) / ppu, (r.w * 0.47) / ppu, tint, (0.22 + lift * 0.22) * padAlpha);
          if ((selected || hovered) && lift > 0.012)
            this._plane(cam, 4, 1, 0, padY + 0.008, 0, (r.w * 0.73) / ppu, (r.w * 0.62) / ppu, tint, 0.54 * lift * padAlpha);
        }
        this.solid.count = 0;
        const fits = state.fits?.[i] !== false;
        const shade = fits ? tint : colorMix(this.mixColor, BASE, STONE, 0.44);
        const travel = (1 - dealT) ** 3;
        const bob = this._dockBob(i);
        const pieceScale = 1 - travel * 0.48;
        const pieceLift = bob + travel * 1.6;
        this._piece(piece, shade, pieceScale, pieceLift, offset.q, 0.035 + lift * 0.2);
        gl.depthMask(true);
        gl.disable(gl.BLEND);
        this._voxels(this.solid, cam);
        snapshot.slotHits.push({
          slot: i, rect: r, piece, dealT,
          x: r.cx, y: r.cy,
          scale: (ppu * pieceScale) / Math.max(1, this.main.pixels),
          lift: pieceLift / Math.max(0.01, pieceScale)
        });
      }
      if (moves.length) {
        this._viewport(this.dockRect, true);
        for (const { from, to, piece, rect, t } of moves) {
          const tint = state.fits?.[to] === false ? colorMix(this.mixColor, BASE, STONE, 0.44) : colorAt(piece.color);
          const pixels = this._dockPixels(piece, rect);
          const lift = lerp(this._dockBob(from), this._dockBob(to), t);
          this._movingPiece(this.dockRect, piece, rect.cx, rect.cy,
            pixels, state.rotAnims?.[to], now, tint,
            lift, 0.035 + 0.2 * this.slotLift[to]);
          snapshot.keptHits.push({
            slot: to, rect, piece, x: rect.cx, y: rect.cy,
            scale: pixels / Math.max(1, this.main.pixels), lift
          });
        }
      }
      gl.disable(gl.SCISSOR_TEST);
      if (flying.length) this._viewport(this.fullRect);
      for (const f of flying) {
        if (state.drag?.slot === f.slot) continue;
        const to = rects[f.slot], t = progressOf(f, now, 190), eased = 1 - (1 - t) ** 3;
        const arc = 4 * eased * (1 - eased) * Math.min(25, Math.hypot(to.cx - f.fromX, to.cy - f.fromY) * 0.10);
        const fx = lerp(f.fromX, to.cx, eased), fy = lerp(f.fromY, to.cy, eased) - arc;
        const lift = lerp(f.fromLift || 0, this._dockBob(f.slot), eased);
        const pixels = lerp(this.main.pixels * (f.fromScale ?? 0.88), this._dockPixels(f.piece, to), eased);
        const tint = state.fits?.[f.slot] === false ? colorMix(this.mixColor, BASE, STONE, 0.44) : colorAt(f.piece.color);
        this._movingPiece(this.fullRect, f.piece, fx, fy, pixels, state.rotAnims?.[f.slot], now,
          tint, lift, lerp(0.23, 0.035 + this.slotLift[f.slot] * 0.2, eased));
        const shape = f.piece.cells ? f.piece : f.piece.shape;
        snapshot.returningHits.push({
          slot: f.slot, piece: f.piece,
          cells: shape.cells, w: shape.w, h: shape.h, d: shape.d,
          x: fx, y: fy,
          scale: pixels / Math.max(1, this.main.pixels), pixels, lift, kept: !!f.kept, fromSlide: !!f.fromSlide,
          q: rotationOffset(state.rotAnims?.[f.slot], now).q,
          yaw: this.yaw, pitch: this.pitch
        });
      }
      return snapshot;
    }
    _floatingPiece(drag, rotation, now, dt) {
      const piece = drag.piece,
        r = this.fullRect;
      if (!piece) return;
      if (!drag.moved && drag.caught) {
        this.floatX = drag.caught.x;
        this.floatY = drag.caught.y;
        this.floatingSlot = drag.slot;
        this.floatingScale = drag.caught.scale;
        this.floatingLift = drag.caught.lift || 0;
        this._viewport(r);
        this._movingPiece(r, piece, this.floatX, this.floatY, this.main.pixels * drag.caught.scale, rotation, now,
          colorAt(piece.color), this.floatingLift, 0.23);
        return;
      }
      const x = drag.clientX ?? drag.x,
        y = (drag.clientY ?? drag.y) - (drag.touchLiftPx || 0);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      const follow = this.floatingSlot === drag.slot ? 1 - Math.exp(-dt * 53) : 1;
      this.floatX = lerp(this.floatX ?? x, x, follow);
      this.floatY = lerp(this.floatY ?? y, y, follow);
      this.floatingSlot = drag.slot;
      this.floatingScale = 0.88;
      this.floatingLift = 0;
      this._viewport(r);
      this._movingPiece(r, piece, this.floatX, this.floatY, this.main.pixels * 0.88, rotation, now,
        colorAt(piece.color), 0, 0.23);
    }
    _post() {
      const gl = this.gl,
        p = this.programs,
        [scene, a, b] = this.targets;
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      gl.depthMask(false);
      gl.bindVertexArray(this.emptyVAO);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, a.id);
      gl.viewport(0, 0, a.w, a.h);
      gl.useProgram(p.extract.id);
      gl.uniform1i(p.extract.uImage, 0);
      gl.uniform2f(p.extract.uStep, 0.5 / scene.w, 0.5 / scene.h);
      gl.bindTexture(gl.TEXTURE_2D, scene.color);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.useProgram(p.blur.id);
      gl.uniform1i(p.blur.uImage, 0);
      for (let i = 0; i < 2; i++) {
        const radius = (i ? 2.45 : 1.04) * this.dpr;
        gl.bindFramebuffer(gl.FRAMEBUFFER, b.id);
        gl.bindTexture(gl.TEXTURE_2D, a.color);
        gl.uniform2f(p.blur.uStep, radius / a.w, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindFramebuffer(gl.FRAMEBUFFER, a.id);
        gl.bindTexture(gl.TEXTURE_2D, b.color);
        gl.uniform2f(p.blur.uStep, 0, radius / a.h);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, scene.w, scene.h);
      gl.useProgram(p.composite.id);
      gl.bindTexture(gl.TEXTURE_2D, scene.color);
      gl.uniform1i(p.composite.uImage, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, a.color);
      gl.uniform1i(p.composite.uGlow, 1);
      gl.uniform1f(p.composite.uPulse, this.pulse);
      gl.uniform2f(p.composite.uStep, this.dpr / scene.w, this.dpr / scene.h);
      gl.uniform1f(p.composite.uAA, this.dpr < 1.6 ? 1 : 0);
      gl.uniform2f(p.composite.uTexel, 1 / scene.w, 1 / scene.h);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.activeTexture(gl.TEXTURE0);
    }
    render(now, state) {
      if (!this.ok || this.disposed || !state) return;
      const game = state.game || state,
        board = state.board || game.board,
        tray = state.tray || game.tray || EMPTY;
      if (!board) return;
      const n = state.n || game.size || Math.round(Math.cbrt(board.length));
      if (this.n !== n) this.setBoardSize(n);
      const elapsed = this.lastNow === null ? 1 / 60 : Math.max(0, (now - this.lastNow) * 0.001);
      const dt = Math.min(0.05, elapsed);
      this.lastNow = now;
      this.time += dt;
      this.aimBobFreeze = state.aiming ?? (!!state.drag || state.selectedSlot >= 0);
      const insetEase = 1 - Math.exp(-dt * 9);
      this.resultInsetBottom = lerp(this.resultInsetBottom, Math.max(0, state.resultInsetBottom || 0), insetEase);
      this.resultInsetRight = lerp(this.resultInsetRight, Math.max(0, state.resultInsetRight || 0), insetEase);
      if (this.resultInsetBottom > 0.5 || this.resultInsetRight > 0.5) this.targetZoom = 1;
      if (state.overT0 > 0 && now >= state.overT0) this.targetYaw += dt * 0.065;
      this._spring('yaw', 'yawVelocity', 'targetYaw', 13, dt);
      this._spring('pitch', 'pitchVelocity', 'targetPitch', 13, dt);
      this._spring('zoom', 'zoomVelocity', 'targetZoom', 13, dt);
      if (!this.aimBobFreeze) {
        this.bobTime += dt;
        this.wobbleTime += dt;
        const v = this.recoilVelocity + this.recoil * 12,
          e = Math.exp(-dt * 12);
        this.recoil = (this.recoil + v * dt) * e;
        this.recoilVelocity = (this.recoilVelocity - v * 12 * dt) * e;
        this.trauma = Math.max(0, this.trauma - dt * 1.7);
      }
      this.pulse *= Math.exp(-dt * 5);
      this._advanceClearLight(now);
      this.combo = lerp(this.combo, saturate((state.comboStreak ?? game.streak ?? 0) / 5), 1 - Math.exp(-dt * 3));
      this.dustPhase += dt * (1 + this.combo * 0.85);
      this._aimBoard();
      const effectDt = Math.min(dt, Math.max(0, elapsed - this.freeze));
      this.freeze = Math.max(0, this.freeze - elapsed);
      this._advanceParticles(effectDt);
      const gl = this.gl,
        scene = this.targets[0],
        sky = this.programs.sky;
      gl.bindFramebuffer(gl.FRAMEBUFFER, scene.id);
      gl.viewport(0, 0, scene.w, scene.h);
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
      gl.depthMask(true);
      gl.clearDepth(1);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.useProgram(sky.id);
      gl.bindVertexArray(this.emptyVAO);
      gl.uniform2f(sky.uSize, this.w, this.h);
      gl.uniform1f(sky.uTime, this.time);
      gl.uniform1f(sky.uCombo, this.combo);
      gl.uniform1f(sky.uClearBeat, this.clearBeat);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const ghost = state.blockedGhost || state.ghost || state.drag?.ghost;
      const piece = ghost?.piece || ghost?.shape || state.drag?.piece || tray[state.selectedSlot];
      this._board(board, state, ghost, piece, dt, now);
      this._effects();
      const traySnap = this._dock(tray, state, now, dt);
      if (state.drag && !ghost) this._floatingPiece(state.drag, state.rotAnims?.[state.drag.slot], now, dt);
      else this.floatingSlot = -1;
      this._post();
      gl.flush();
      traySnap.t = performance.now();
      this.trayHistory.push(traySnap);
      // Keep the frame visible at the start of the lookup window as well.
      while (this.trayHistory.length > 2 && this.trayHistory[1].t < traySnap.t - 1600) this.trayHistory.shift();
      if (this.trayHistory.length > 1200) this.trayHistory.shift();
    }
  }

  root.TBRenderer3D = TBRenderer3D;
  if (typeof module !== 'undefined' && module.exports) module.exports = TBRenderer3D;
})(typeof window !== 'undefined' ? window : globalThis);
