"""Independent Tesseract crops sharing one model load per language and PSM."""

from pathlib import Path
from tempfile import TemporaryDirectory

import pytesseract


def _pages(data, count):
    """Split TSV at page headers, retaining empty pages. Reject partial lists."""
    pages = data["page_num"]
    starts = [i for i, level in enumerate(data["level"]) if level == 1]
    if [pages[i] for i in starts] != list(range(1, count + 1)):
        raise ValueError("incomplete Tesseract page list")
    return [{k: v[a:b] for k, v in data.items()} for a, b in zip(starts, starts[1:] + [len(pages)])]


def recognize_batch(images, langs, psm, *, text=False, indices=None):
    def recognize(source, config):
        if text:
            return pytesseract.image_to_string(source, lang=langs, config=config)
        return pytesseract.image_to_data(source, lang=langs, config=config, output_type=pytesseract.Output.DICT)

    config = f"--psm {psm}"
    if len(images) > 1:
        try:
            with TemporaryDirectory(prefix="region-ocr-") as directory:
                root = Path(directory).resolve()
                if "\n" in str(root) or "\r" in str(root):
                    raise ValueError("unsafe OCR list path")
                files = [root / f"{i}.png" for i in (range(len(images)) if indices is None else indices)]
                for image, file in zip(images, files):
                    image.save(file, compress_level=1)
                manifest = root / "pages.txt"
                manifest.write_text("".join(f"{name}\n" for name in files), encoding="utf-8")
                output = recognize(str(manifest), config + " -c classify_enable_learning=0 -c tessedit_enable_doc_dict=0")
                pages = output.split("\f") if text else _pages(output, len(images))
                if len(pages) == len(images):
                    return pages
        except (OSError, ValueError, KeyError, IndexError, TypeError, RuntimeError):
            # Older engines can omit pages. Discard the entire attempted batch.
            pass
    return [recognize(image, config) for image in images]
