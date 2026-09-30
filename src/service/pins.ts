// The one Lightpanda release this plugin installs: an official GitHub release of lightpanda-io/browser, pinned by
// tag, and for each asset its exact size and the SHA-256 GitHub publishes as the asset digest (checked against the
// release API on 2026-09-30; the aarch64-macos binary was also downloaded and hashed). A download is kept only when
// both match. Platforms without an asset here show "not supported yet".

export interface PinnedAsset {
  /** The release asset's file name. */
  name: string;
  bytes: number;
  sha256: string;
}

export interface PinnedRelease {
  repository: string;
  tag: string;
  /** `${process.platform}-${process.arch}` → asset. */
  assets: Readonly<Record<string, PinnedAsset>>;
}

export const LIGHTPANDA_RELEASE: PinnedRelease = Object.freeze({
  repository: 'lightpanda-io/browser',
  tag: '0.4.1',
  assets: Object.freeze({
    'darwin-arm64': { name: 'lightpanda-aarch64-macos', bytes: 82_963_624, sha256: '99e67739ed8cf5b985af7cbfa7c76b2bab257b171b2dad21109bd74b4f3bb510' },
    'darwin-x64': { name: 'lightpanda-x86_64-macos', bytes: 86_437_126, sha256: '9f8ed2787476e39e9c8ba4890a4971391fb7098bbe6384350b21a3649b485eec' },
    'linux-x64': { name: 'lightpanda-x86_64-linux', bytes: 172_810_272, sha256: '1d40801e72c0bc61b2cbd3f3562bcfc46de7b79e0568f33f686b64f2e587610a' },
    'linux-arm64': { name: 'lightpanda-aarch64-linux', bytes: 177_491_280, sha256: '664775c7f5ab69cc3189954c7f9345e25c167cb4dace016173e629f9a5e82c42' }
  })
});

/** Hosts a release download may be served from: GitHub, then the release-asset CDN it redirects to. */
export const RELEASE_HOSTS: ReadonlySet<string> = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com'
]);

export function platformKey(platform: string = process.platform, arch: string = process.arch): string {
  return `${platform}-${arch}`;
}

export function pinnedAsset(key: string = platformKey(), release: PinnedRelease = LIGHTPANDA_RELEASE): PinnedAsset | null {
  return Object.hasOwn(release.assets, key) ? release.assets[key]! : null;
}

export function assetUrl(asset: PinnedAsset, release: PinnedRelease = LIGHTPANDA_RELEASE): string {
  return `https://github.com/${release.repository}/releases/download/${release.tag}/${asset.name}`;
}
