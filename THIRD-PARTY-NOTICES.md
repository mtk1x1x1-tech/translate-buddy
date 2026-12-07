# Third-Party Notices

This project's own code is MIT-licensed (see `LICENSE`). It builds on the
following third-party components and assets.

## Bundled in the extension

| Component | License | Source | Notes |
|---|---|---|---|
| Manga bubble detector `yolo26n.onnx` | Apache-2.0 | [Kiuyha/Manga-Bubble-YOLO](https://huggingface.co/Kiuyha/Manga-Bubble-YOLO) | YOLO26-Nano ONNX weights, bundled as `ocr/yolo26n.onnx`; details in `src/ocr/MODEL-NOTICE.txt` |
| pdf.js (`pdf.worker.min.mjs` + the module bundled into `content/pdf.js`) | Apache-2.0 | [mozilla/pdf.js](https://github.com/mozilla/pdf.js) | bundled from the `pdfjs-dist` npm package |
| tesseract.js | Apache-2.0 | [naptha/tesseract.js](https://github.com/naptha/tesseract.js) | OCR runtime; language data (eng/jpn/chi_tra/chi_sim/kor) is downloaded at runtime from the Tesseract.js CDN, traineddata is Apache-2.0 |
| onnxruntime-web | MIT | [microsoft/onnxruntime](https://github.com/microsoft/onnxruntime) | WASM + WebGPU inference runtime |
| Chrome built-in Translator API | — | [developer.chrome.com](https://developer.chrome.com/docs/ai/translator-api) | optional on-device ja→zh-Hant translation; model ships with the browser, nothing is bundled |

## Downloaded at runtime (never bundled in this repository)

| Component | License | Source | Notes |
|---|---|---|---|
| manga-ocr-charspot nano / small | Code Apache-2.0, **weights CC BY-NC-SA 4.0 (non-commercial)** | [muscgab/manga-ocr-charspot-nano](https://huggingface.co/muscgab/manga-ocr-charspot-nano) · [muscgab/manga-ocr-charspot-small](https://huggingface.co/muscgab/manga-ocr-charspot-small) | optional specialized manga OCR; weights download from Hugging Face only when the user enables it |

Because the CharSpot weights are licensed CC BY-NC-SA, the specialized manga
OCR feature is for **non-commercial use only**. The extension works without it
(Tesseract fallback), and nothing is downloaded until it is enabled in
Settings.

## Trademarks

Naver, Naver Webtoon, Shonen Jump+ and other site names are trademarks of
their respective owners. This extension is not affiliated with, endorsed by,
or sponsored by any of them. It renders a personal-use translation overlay in
the browser and does not download, store, or redistribute site artwork.
