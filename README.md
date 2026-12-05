# TetBreak 3D Enhanced

Ein vollwertiges **3D-Block-Puzzle**: Dreidimensionale Polycubes direkt in einen schwebenden 3D-Würfel bauen, komplette 2D-Ebenen in **allen drei Raumachsen** (horizontale Böden `Y` sowie vertikale Wände `X` und `Z`) sprengen und den eigenen Highscore knacken.

## Features
- **Echtes 3D-Gameplay:** Volumetrische Würfel-Arenen (`4×4×4` & `5×5×5`), dreh- und kippbare 3D-Polycubes, 360°-Orbit-Kamera, synchronisiertes 3D-Dock und Kristall-Röntgenblick für jede Höhenebene.
- **Vier Spielmodi** (eigener Highscore pro Modus):
  - **Normal (`4×4×4`):** 64 Voxel, 3 drehbare 3D-Teile pro Runde.
  - **Fix (`4×4×4`, ohne Drehen):** 64 Voxel, 3 Teile pro Runde – Drehen und Kippen sind gesperrt; jede 3D-Form muss exakt so gelegt werden, wie sie erscheint.
  - **Fortgeschritten (`5×5×5`):** 125 Voxel, 4 Teile pro Runde, komplexe 3D-Pentacubes, Treppen, Bögen und Kreuze.
  - **Schwer (`5×5×5`):** 125 Voxel, die kniffligsten 3D-Formen. Von 4 Teilen legst du 3, das vierte bleibt für die nächste Runde.
- **WebGL2 PBR + HDR-Bloom Engine:** Abgeschrägte 3D-Voxel mit Echtzeit-Ambient-Occlusion, holografischer Ebenen-Vorschau, 3D-Explosionspartikeln mit Bodenabprall und Schockwellen-Ringen — komplett ohne externe Abhängigkeiten, 100 % offlinefähig.
- **Prozedurales Web-Audio-Sounddesign:** Taktiles Holz-/Keramik-Feedback mit höhenabhängiger Tonhöhe, Hall-Raumklang, harmonisch ansteigenden Combo-Arpeggien und optionalem reaktivem Ambient-Klang.

## Steuerung
- **Platzieren:** Teil aus dem 3D-Dock ziehen oder antippen & in den Würfel klicken.
- **3D-Drehung:** `R` (horizontal drehen) · `F` (vertikal kippen) dreht alle Teile im 3D-Dock gleichzeitig (außer im Modus **Fix**).
- **Kamera:** Leeren Raum frei in alle 360° ziehen – auch **unter den Würfel** (der Boden wird automatisch durchsichtig) · `Q` / `E` für 90°-Schritte · `V` für Perspektive (`ISO` / `HOCH` / `UNTEN` / `FRONT`).
- **Höhenebene & Röntgenblick:** Mausrad · `W`/`S` oder `↑`/`↓` · `1`–`5` (`0` = Auto) oder über die `EBENE`-Leiste rechts.
