/** Interleaved 8-bit pixels: 1 channel is grayscale, 3 is RGB. */
export interface Image {
  width: number;
  height: number;
  channels: 1 | 3;
  data: Uint8Array;
}

export type SourceKind = 'webcam' | 'video' | 'folder' | 'synthetic';

export interface Frame {
  image: Image;
  /** Position in the source, in milliseconds. Never goes backwards. */
  timeMs: number;
}
