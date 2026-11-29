import type { SyncFileKind } from "../metadata/schema";

/** Only known text formats get line-merge conflicts; anything else (pptx, webp, docx...) is kept intact as binary. */
export function kindFor(path: string): SyncFileKind { return /\.json$/i.test(path) ? "json" : /\.(md|markdown|txt|css|csv|tsv|canvas|html?|xml|svg|ya?ml|js|ts|tex|bib)$/i.test(path) ? "text" : "binary"; }
