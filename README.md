# AR Menu — demo

Scan the QR code, the camera opens, and each dish appears life-size on your table. Swipe to see the next one.

- Live demo (GitHub Pages): https://eladnan.github.io/ar-menu/
- Android Chrome: true AR. Move the phone over the table, then tap to place the dish.
- iPhone: the dish is shown over the camera feed and stays in place when you tilt the phone, plus a button that opens Apple's own AR viewer for the current dish.

## Adding a real dish scan
1. Scan the dish with KIRI Engine / Polycam / RealityScan and export it as **GLB** (keep it under about 5 MB).
2. Put it in `models/` with the dish id as the file name, e.g. `models/tacos.glb`.
3. Commit. Pages updates within about a minute.

Current menu: two real photogrammetry scans, `models/pizza.glb` and `models/sushi-boat.glb`. Their textures were resized and their geometry meshopt-compressed to keep each under about 3 MB.
