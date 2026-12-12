import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import JSZip from "jszip";

// Keep the original archive intact until every requested transformation and
// the final ZIP directory have been written successfully.
export async function rewriteSlides(bytes, outputPath, transforms) {
  const zip = await JSZip.loadAsync(bytes);
  const changes = [...transforms];
  for (let offset = 0; offset < changes.length; offset += 4) {
    await Promise.all(changes.slice(offset, offset + 4).map(async ([index, transform]) => {
      const path = `ppt/slides/slide${index + 1}.xml`;
      const part = zip.file(path);
      if (!part) throw new Error(`missing slide XML: ${path}`);
      zip.file(path, transform(await part.async("string")));
    }));
  }
  const temporary = `${outputPath}.${randomUUID()}.tmp`;
  try {
    // Store each entry size in its local header. LibreOffice rejects data descriptors.
    await pipeline(zip.generateNodeStream({ streamFiles: false }), createWriteStream(temporary, { flags: "wx" }));
    await rename(temporary, outputPath);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function writePresentation(pptx, outputPath, transforms) {
  if (!transforms.size) return pptx.writeFile({ fileName: outputPath });
  await rewriteSlides(await pptx.write({ outputType: "nodebuffer" }), outputPath, transforms);
}
