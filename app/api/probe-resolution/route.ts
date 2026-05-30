/**
 * Probe Resolution API
 * Fetches actual video resolution by parsing m3u8 manifests.
 * Accepts a batch of videos and streams results back via SSE.
 */

import { NextRequest } from 'next/server';
import { getSourceById } from '@/lib/api/video-sources';
import { getVideoDetail } from '@/lib/api/detail-api';
import { fetchWithTimeout } from '@/lib/api/http-utils';
import {
  extractResolutionHint,
  extractVariantPlaylistUrls,
  parseResolutionFromManifest,
  type ResolutionProbeLabel,
} from '@/lib/player/resolution-probe-utils';
import type { VideoSource } from '@/lib/types';

export const runtime = 'edge';

interface ProbeRequest {
  id: string | number;
  source: string;
  episodeIndex?: number;
}

interface ProbeResult {
  id: string | number;
  source: string;
  episodeIndex?: number;
  resolution: ResolutionProbeLabel | null;
  resolutionOrigin: 'manifest' | 'hint';
  error?: string;
}

function isValidProbeRequest(value: unknown): value is ProbeRequest {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if (v.id === undefined || v.id === null) return false;
  if (typeof v.id !== 'string' && typeof v.id !== 'number') return false;
  if (typeof v.source !== 'string' || v.source.length === 0) return false;
  if (v.episodeIndex !== undefined && typeof v.episodeIndex !== 'number') return false;
  return true;
}

function isValidSourceConfig(value: unknown): value is VideoSource {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const source = value as Partial<VideoSource>;
  return typeof source.id === 'string' &&
    typeof source.name === 'string' &&
    typeof source.baseUrl === 'string' &&
    typeof source.searchPath === 'string' &&
    typeof source.detailPath === 'string';
}

function buildSourceConfigMap(rawConfigs: unknown): Map<string, VideoSource> {
  const configs = new Map<string, VideoSource>();
  if (!Array.isArray(rawConfigs)) {
    return configs;
  }

  for (const config of rawConfigs) {
    if (isValidSourceConfig(config)) {
      configs.set(config.id, config);
    }
  }

  return configs;
}

function looksLikeManifest(text: string): boolean {
  const trimmed = text.trimStart();
  return trimmed.startsWith('#EXTM3U') || trimmed.startsWith('#EXT');
}

async function fetchManifestText(url: string, timeoutMs: number): Promise<string> {
  const response = await fetchWithTimeout(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
  }, timeoutMs);

  if (!response.ok) {
    throw new Error(`Manifest fetch failed with status ${response.status}`);
  }

  const text = await response.text();

  if (!text || text.trim().length === 0) {
    throw new Error('Manifest response body is empty');
  }

  if (!looksLikeManifest(text)) {
    throw new Error('Response does not appear to be a valid m3u8 manifest');
  }

  return text;
}

async function probeManifestResolution(
  targetUrl: string,
  m3u8Content: string,
  detailHint: ResolutionProbeLabel | null
): Promise<{ resolution: ResolutionProbeLabel | null; origin: 'manifest' | 'hint' }> {
  const directResolution = parseResolutionFromManifest(m3u8Content, targetUrl);
  if (directResolution) {
    return { resolution: directResolution, origin: 'manifest' };
  }

  const variantUrls = extractVariantPlaylistUrls(m3u8Content, targetUrl).slice(0, 4);
  for (const variantUrl of variantUrls) {
    const variantHint = extractResolutionHint(variantUrl);
    if (variantHint?.width || variantHint?.height) {
      return { resolution: variantHint, origin: 'manifest' };
    }

    try {
      const variantContent = await fetchManifestText(variantUrl, 6000);
      const variantResolution = parseResolutionFromManifest(variantContent, variantUrl);
      if (variantResolution) {
        return { resolution: variantResolution, origin: 'manifest' };
      }
    } catch {
      // Continue trying the next variant.
    }
  }

  const fallbackHint = extractResolutionHint(targetUrl, m3u8Content) || detailHint;
  return {
    resolution: fallbackHint,
    origin: fallbackHint ? 'hint' : 'manifest',
  };
}

function errorResult(video: ProbeRequest, message: string): ProbeResult {
  return {
    id: video.id,
    source: video.source,
    episodeIndex: video.episodeIndex,
    resolution: null,
    resolutionOrigin: 'manifest',
    error: message,
  };
}

async function probeOne(video: ProbeRequest, providedConfigs: Map<string, VideoSource>): Promise<ProbeResult> {
  try {
    const sourceConfig = providedConfigs.get(video.source) || getSourceById(video.source);
    if (!sourceConfig) {
      return errorResult(video, 'Unknown video source');
    }

    const detail = await getVideoDetail(video.id, sourceConfig);
    if (!detail.episodes || detail.episodes.length === 0) {
      return errorResult(video, 'No episodes found');
    }

    const episodeIndex = typeof video.episodeIndex === 'number'
      ? Math.min(Math.max(video.episodeIndex, 0), detail.episodes.length - 1)
      : 0;
    const targetUrl = detail.episodes[episodeIndex]?.url || detail.episodes[0]?.url;
    if (!targetUrl) {
      return errorResult(video, 'Episode URL unavailable');
    }

    const detailHint = extractResolutionHint(detail.vod_remarks, targetUrl);

    let m3u8Content: string;
    try {
      m3u8Content = await fetchManifestText(targetUrl, 8000);
    } catch (e) {
      return {
        id: video.id,
        source: video.source,
        episodeIndex,
        resolution: detailHint,
        resolutionOrigin: detailHint ? 'hint' : 'manifest',
        error: e instanceof Error ? e.message : 'Manifest fetch failed',
      };
    }

    const probed = await probeManifestResolution(targetUrl, m3u8Content, detailHint);
    return { id: video.id, source: video.source, episodeIndex, resolution: probed.resolution, resolutionOrigin: probed.origin };
  } catch (e) {
    return errorResult(video, e instanceof Error ? e.message : 'Probe failed');
  }
}

export async function POST(request: NextRequest) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  if (!body || typeof body !== 'object') {
    return new Response(JSON.stringify({ error: 'Request body must be a JSON object' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const { videos: rawVideos, sourceConfigs: rawSourceConfigs } = body as Record<string, unknown>;

  if (!Array.isArray(rawVideos) || rawVideos.length === 0) {
    return new Response(JSON.stringify({ error: 'Missing or empty videos array' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const videos: ProbeRequest[] = rawVideos.filter(isValidProbeRequest);
  if (videos.length === 0) {
    return new Response(
      JSON.stringify({ error: 'No valid video entries: each item must have an id and a non-empty source string' }),
      { status: 422, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const sourceConfigs = buildSourceConfigMap(rawSourceConfigs);
  const batch = videos.slice(0, 100);

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const CONCURRENCY = 6;
      let index = 0;

      async function processNext(): Promise<void> {
        while (index < batch.length) {
          const current = batch[index++];
          try {
            const result = await probeOne(current, sourceConfigs);
            const line = `data: ${JSON.stringify(result)}\n\n`;
            controller.enqueue(encoder.encode(line));
          } catch {
            const fallback: ProbeResult = {
              id: current.id,
              source: current.source,
              resolution: null,
              resolutionOrigin: 'manifest',
              error: 'Unexpected probe failure',
            };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(fallback)}\n\n`));
          }
        }
      }

      const workers = Array.from({ length: Math.min(CONCURRENCY, batch.length) }, () => processNext());
      await Promise.all(workers);
      controller.enqueue(encoder.encode('data: {"done":true}\n\n'));
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    },
  });
}
