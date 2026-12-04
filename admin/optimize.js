/* Shrinks a 3D scan in the browser before upload: textures to max 2048 px JPEG (PNG when transparent),
   very dense meshes simplified, then meshopt-compressed. Loaded only when a .glb is chosen. */
const V = "4.5.1", CDN = "https://cdn.jsdelivr.net/npm/";
let libs;
async function load() {
  if (!libs) libs = Promise.all([
    import(`${CDN}@gltf-transform/core@${V}/+esm`),
    import(`${CDN}@gltf-transform/extensions@${V}/+esm`),
    import(`${CDN}@gltf-transform/functions@${V}/+esm`),
    import(`${CDN}meshoptimizer@0.25.0/+esm`),
  ]);
  return libs;
}

const MAX_TEX = 2048, MAX_TRIS = 250000;

async function shrinkImage(bytes, mime) {
  const bmp = await createImageBitmap(new Blob([bytes], { type: mime }));
  const scale = Math.min(1, MAX_TEX / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * scale)), h = Math.max(1, Math.round(bmp.height * scale));
  const cv = document.createElement("canvas"); cv.width = w; cv.height = h;
  const cx = cv.getContext("2d", { willReadFrequently: true }); cx.drawImage(bmp, 0, 0, w, h); bmp.close?.();
  let alpha = false;
  if (mime === "image/png") { const d = cx.getImageData(0, 0, w, h).data; for (let i = 3; i < d.length; i += 4 * 7) if (d[i] < 250) { alpha = true; break; } }
  const type = alpha ? "image/png" : "image/jpeg";
  const blob = await new Promise((res) => cv.toBlob(res, type, 0.85));
  const out = new Uint8Array(await blob.arrayBuffer());
  return out.byteLength < bytes.byteLength || scale < 1 ? { bytes: out, mime: type } : null;
}

export async function optimizeGlb(file, onStep = () => {}) {
  onStep("Loading tools…");
  const [{ WebIO }, { ALL_EXTENSIONS }, F, { MeshoptEncoder, MeshoptDecoder, MeshoptSimplifier }] = await load();
  await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready, MeshoptSimplifier.ready]);
  const io = new WebIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ "meshopt.decoder": MeshoptDecoder, "meshopt.encoder": MeshoptEncoder });
  onStep("Reading the scan…");
  const doc = await io.readBinary(new Uint8Array(await file.arrayBuffer()));
  const root = doc.getRoot();

  onStep("Resizing textures…");
  for (const tex of root.listTextures()) {
    const img = tex.getImage(), mime = tex.getMimeType();
    if (!img || !/image\/(png|jpeg|webp)/.test(mime)) continue;
    try { const r = await shrinkImage(img, mime); if (r) { tex.setImage(r.bytes).setMimeType(r.mime); if (tex.getURI()) tex.setURI(tex.getURI().replace(/\.\w+$/, r.mime === "image/png" ? ".png" : ".jpg")); } } catch (e) { console.warn("texture skipped", e); }
  }

  let tris = 0;
  for (const m of root.listMeshes()) for (const p of m.listPrimitives()) { const idx = p.getIndices(), pos = p.getAttribute("POSITION"); tris += (idx ? idx.getCount() : pos ? pos.getCount() : 0) / 3; }
  const steps = [F.dedup(), F.prune(), F.weld()];
  if (tris > MAX_TRIS) { onStep(`Simplifying ${Math.round(tris / 1000)}k triangles…`); steps.push(F.simplify({ simplifier: MeshoptSimplifier, ratio: MAX_TRIS / tris, error: 0.002 })); }
  onStep("Compressing…");
  steps.push(F.meshopt({ encoder: MeshoptEncoder, level: "medium" }));
  await doc.transform(...steps);
  const out = await io.writeBinary(doc);
  return { file: new File([out], file.name.replace(/\.glb$/i, "") + ".glb", { type: "model/gltf-binary" }), tris: Math.round(tris) };
}
