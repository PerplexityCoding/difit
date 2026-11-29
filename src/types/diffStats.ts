// Size statistics for the files of a diff (difit fork: diff stats modal).

export interface ContentSize {
  /** Raw size in bytes. */
  bytes: number;
  /** Size after gzip (level 9), in bytes. */
  gzip: number;
  /**
   * Size after minification then gzip, in bytes. `null` when the file type
   * cannot be minified (markdown, images, …) or minification failed.
   */
  minGzip: number | null;
}

export interface FileSizeStats {
  path: string;
  /** Size on the base side; `null` for added files or unreadable blobs. */
  old: ContentSize | null;
  /** Size on the target side; `null` for deleted files or unreadable blobs. */
  new: ContentSize | null;
}

export interface SizeStatsResponse {
  files: FileSizeStats[];
  /** `false` when the minifier could not be loaded; every `minGzip` is then null. */
  minifyAvailable: boolean;
}
