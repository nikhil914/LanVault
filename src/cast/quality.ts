export type CastResolution = '480p' | '720p' | '1080p';
export type CastFps = 15 | 30 | 60;

export interface CastQuality {
  resolution: CastResolution;
  fps: CastFps;
  maxBitrateKbps: number;
}

export const DEFAULT_CAST_QUALITY: CastQuality = {
  resolution: '720p',
  fps: 30,
  maxBitrateKbps: 2500
};

export function resolutionSize(resolution: CastResolution): { width: number; height: number } {
  switch (resolution) {
    case '480p':
      return { width: 854, height: 480 };
    case '1080p':
      return { width: 1920, height: 1080 };
    default:
      return { width: 1280, height: 720 };
  }
}
