import {
  BillingApi,
  Configuration,
  PreviewsApi,
  SitesApi,
  UploadsApi,
  type APIInitUploadResponse,
  type APIPresignedFile,
  type APIPreview,
  type APISiteWithStats,
  type APISubscriptionView,
} from '@nippy/api-client-fetch';
import { validateBatch } from '@nippy/upload-rules';

import { NippyError, toNippyError } from './errors';
import { contentTypeFor } from './mime';

/** A file to publish: relative path + bytes (strings are UTF-8 encoded). */
export interface LocalFile {
  path: string;
  content: Uint8Array | string;
  /** Defaults to an extension-based guess. */
  contentType?: string;
}

export interface DeployResult {
  siteId: string;
  subdomain: string;
  /** The live address, e.g. `https://my-thing.nippy.site`. */
  url: string;
  /** `inactive` means the plan's live-site cap held it back from serving. */
  status: string;
  filesUploaded: number;
}

export interface NippyClientOptions {
  /** A `nippy_…` API token with at least `sites:read` + `sites:deploy`. */
  token: string;
  /** Override for local/staging backends. */
  baseUrl?: string;
  /** Identifies the integration in analytics, e.g. `nippy-cli/0.1.0`. */
  userAgent?: string;
}

const DEFAULT_BASE_URL = 'https://api.nippy.host';
const SITE_HOST_SUFFIX = '.nippy.site';
const PUT_CONCURRENCY = 4;

const encode = (content: Uint8Array | string): Uint8Array =>
  typeof content === 'string' ? new TextEncoder().encode(content) : content;

interface PreparedFile {
  path: string;
  bytes: Uint8Array;
  contentType: string;
}

const prepare = (files: LocalFile[]): PreparedFile[] => {
  const prepared = files.map((f) => ({
    path: f.path,
    bytes: encode(f.content),
    contentType: f.contentType ?? contentTypeFor(f.path),
  }));

  const verdict = validateBatch(
    prepared.map((f) => ({
      name: f.path,
      size: f.bytes.byteLength,
      contentType: f.contentType,
    })),
  );
  if (!verdict.ok) {
    const details = [
      ...verdict.topLevelErrors,
      ...verdict.failures.map((f) => `${f.name}: ${f.message}`),
    ];
    throw new NippyError('validation', details.join('; '));
  }
  return prepared;
};

/**
 * High-level publish client for programmatic surfaces (CLI, MCP server,
 * browser extension). Wraps the generated fetch client with the platform's
 * upload choreography — `init` → presigned R2 PUTs → `finalize` (ADR 0001,
 * ADR 0033) — and maps failures to user-relayable `NippyError`s.
 */
/** A finished preview deploy: the temporary URL plus its expiry. */
export interface PreviewDeployResult {
  previewId: string;
  slug: string;
  /** The temporary address, e.g. `https://calm-otter-42.preview.nippy.site`. */
  url: string;
  /** When the preview stops serving (24 h; every update resets it). */
  expiresAt: Date;
  filesUploaded: number;
}

export class NippyClient {
  private readonly sites: SitesApi;
  private readonly uploads: UploadsApi;
  private readonly previews: PreviewsApi;
  private readonly billing: BillingApi;

  constructor(options: NippyClientOptions) {
    const config = new Configuration({
      basePath: options.baseUrl ?? DEFAULT_BASE_URL,
      accessToken: options.token,
      headers: {
        Authorization: `Bearer ${options.token}`,
        ...(options.userAgent ? { 'User-Agent': options.userAgent } : {}),
      },
    });
    this.sites = new SitesApi(config);
    this.uploads = new UploadsApi(config);
    this.previews = new PreviewsApi(config);
    this.billing = new BillingApi(config);
  }

  /** Publishes a brand-new site. The name may come back suffixed (`-2`). */
  async createSite(files: LocalFile[], opts: { name?: string } = {}): Promise<DeployResult> {
    const prepared = prepare(files);
    try {
      const name = opts.name ?? (await this.sites.sitesControllerSuggestSubdomain()).subdomain;
      const init = await this.uploads.authenticatedUploadsControllerInit({
        authInitUploadDto: {
          subdomain: name,
          files: prepared.map((f) => ({
            name: f.path,
            size: f.bytes.byteLength,
            contentType: f.contentType,
          })),
        },
      });
      await this.pump(init.files, prepared);
      const done = await this.uploads.authenticatedUploadsControllerFinalize({
        finalizeUploadDto: { uploadBatchId: init.uploadBatchId },
      });
      return {
        siteId: done.siteId,
        subdomain: init.subdomain,
        url: `https://${init.subdomain}${SITE_HOST_SUFFIX}`,
        status: done.status,
        filesUploaded: prepared.length,
      };
    } catch (err) {
      throw await toNippyError(err);
    }
  }

  /**
   * Redeploys an existing site in place — the URL never changes. One
   * revision: upsert every local file, delete every remote path that no
   * longer exists locally. (True content-delta needs server-side hashes —
   * a planned fast-follow; until then this is correct, just not minimal.)
   */
  async redeploySite(siteId: string, files: LocalFile[]): Promise<DeployResult> {
    const prepared = prepare(files);
    try {
      const site = await this.sites.sitesControllerGet({ id: siteId });
      const remote = await this.sites.siteRevisionsControllerListFiles({ id: siteId });
      const localPaths = new Set(prepared.map((f) => f.path));
      const deletes = remote.files.map((f) => f.path).filter((p) => !localPaths.has(p));

      const init = await this.sites.siteRevisionsControllerInitRevision({
        id: siteId,
        initRevisionDto: {
          upserts: prepared.map((f) => ({
            name: f.path,
            size: f.bytes.byteLength,
            contentType: f.contentType,
          })),
          deletes,
        },
      });
      await this.pump(init.files, prepared);
      await this.sites.siteRevisionsControllerFinalizeRevision({
        id: siteId,
        batchId: init.uploadBatchId,
      });
      return {
        siteId,
        subdomain: site.subdomain,
        url: `https://${site.subdomain}${SITE_HOST_SUFFIX}`,
        status: site.status,
        filesUploaded: prepared.length,
      };
    } catch (err) {
      throw await toNippyError(err);
    }
  }

  /** Adds/replaces files without touching anything else on the site. */
  async appendFiles(siteId: string, files: LocalFile[]): Promise<void> {
    const prepared = prepare(files);
    try {
      const init = await this.sites.siteRevisionsControllerInitRevision({
        id: siteId,
        initRevisionDto: {
          upserts: prepared.map((f) => ({
            name: f.path,
            size: f.bytes.byteLength,
            contentType: f.contentType,
          })),
          deletes: [],
        },
      });
      await this.pump(init.files, prepared);
      await this.sites.siteRevisionsControllerFinalizeRevision({
        id: siteId,
        batchId: init.uploadBatchId,
      });
    } catch (err) {
      throw await toNippyError(err);
    }
  }

  /** Removes files in a deletes-only revision (no bytes move). */
  async deleteFiles(siteId: string, paths: string[]): Promise<void> {
    try {
      const init = await this.sites.siteRevisionsControllerInitRevision({
        id: siteId,
        initRevisionDto: { upserts: [], deletes: paths },
      });
      await this.sites.siteRevisionsControllerFinalizeRevision({
        id: siteId,
        batchId: init.uploadBatchId,
      });
    } catch (err) {
      throw await toNippyError(err);
    }
  }

  async listSites(): Promise<APISiteWithStats[]> {
    try {
      const page = await this.sites.sitesControllerList({ page: 1, pageSize: 100 });
      return page.data;
    } catch (err) {
      throw await toNippyError(err);
    }
  }

  async getSiteBySubdomain(subdomain: string): Promise<APISiteWithStats | undefined> {
    const all = await this.listSites();
    return all.find((s) => s.subdomain === subdomain);
  }

  async readSiteFile(siteId: string, path: string): Promise<string> {
    try {
      const res = await this.sites.siteRevisionsControllerFileContent({ id: siteId, path });
      return res.content;
    } catch (err) {
      throw await toNippyError(err);
    }
  }

  async listSiteFiles(siteId: string): Promise<{ path: string; size: number }[]> {
    try {
      const res = await this.sites.siteRevisionsControllerListFiles({ id: siteId });
      return res.files;
    } catch (err) {
      throw await toNippyError(err);
    }
  }

  async checkName(subdomain: string): Promise<{ available: boolean; reason?: string }> {
    try {
      return await this.sites.sitesControllerAvailability({ subdomain });
    } catch (err) {
      throw await toNippyError(err);
    }
  }

  async setMeta(siteId: string, meta: { metaTitle?: string | null; metaDescription?: string | null }): Promise<void> {
    try {
      await this.sites.sitesControllerUpdateMeta({ id: siteId, updateSiteMetaDto: meta });
    } catch (err) {
      throw await toNippyError(err);
    }
  }

  async setPassword(siteId: string, password: string): Promise<void> {
    try {
      await this.sites.sitesControllerSetPassword({
        id: siteId,
        setSitePasswordDto: { password },
      });
    } catch (err) {
      throw await toNippyError(err);
    }
  }

  async removePassword(siteId: string): Promise<void> {
    try {
      await this.sites.sitesControllerClearPassword({ id: siteId });
    } catch (err) {
      throw await toNippyError(err);
    }
  }

  async setIndexable(siteId: string, searchIndexable: boolean): Promise<void> {
    try {
      await this.sites.sitesControllerUpdateIndexable({
        id: siteId,
        updateSiteIndexableDto: { searchIndexable },
      });
    } catch (err) {
      throw await toNippyError(err);
    }
  }

  async getAnalytics(
    siteId: string,
    range: { from: string; to: string; interval?: string },
  ): Promise<unknown> {
    try {
      return await this.sites.sitesControllerGetAnalytics({
        id: siteId,
        from: range.from,
        to: range.to,
        ...(range.interval ? { interval: range.interval } : {}),
      } as never);
    } catch (err) {
      throw await toNippyError(err);
    }
  }

  /** Publishes a temporary preview at a server-assigned random address. */
  async createPreview(files: LocalFile[]): Promise<PreviewDeployResult> {
    const prepared = prepare(files);
    try {
      const init = await this.previews.previewsControllerInitUpload({
        initPreviewUploadDto: {
          files: prepared.map((f) => ({
            name: f.path,
            size: f.bytes.byteLength,
            contentType: f.contentType,
          })),
        },
      });
      await this.pump(init.files, prepared);
      const done = await this.previews.previewsControllerFinalizeUpload({
        finalizePreviewUploadDto: { uploadBatchId: init.uploadBatchId },
      });
      return {
        previewId: done.previewId,
        slug: done.slug,
        url: done.url,
        expiresAt: done.expiresAt,
        filesUploaded: prepared.length,
      };
    } catch (err) {
      throw await toNippyError(err);
    }
  }

  /**
   * Updates a preview in place (same URL, expiry clock resets): upserts the
   * given files and deletes the given paths in one revision.
   */
  async updatePreview(
    previewId: string,
    files: LocalFile[],
    deletePaths: string[] = [],
  ): Promise<PreviewDeployResult> {
    const prepared = prepare(files);
    try {
      const init = await this.previews.previewsControllerInitRevision({
        id: previewId,
        initPreviewRevisionDto: {
          upserts: prepared.map((f) => ({
            name: f.path,
            size: f.bytes.byteLength,
            contentType: f.contentType,
          })),
          deletes: deletePaths,
        },
      });
      await this.pump(init.files, prepared);
      const done = await this.previews.previewsControllerFinalizeRevision({
        id: previewId,
        batchId: init.uploadBatchId,
      });
      return {
        previewId: done.previewId,
        slug: done.slug,
        url: done.url,
        expiresAt: done.expiresAt,
        filesUploaded: prepared.length,
      };
    } catch (err) {
      throw await toNippyError(err);
    }
  }

  /** Every preview on the account, newest first — all states. */
  async listPreviews(): Promise<APIPreview[]> {
    try {
      return (await this.previews.previewsControllerList()).data;
    } catch (err) {
      throw await toNippyError(err);
    }
  }

  /** Discards a preview immediately (refused for promoted previews). */
  async discardPreview(previewId: string): Promise<void> {
    try {
      await this.previews.previewsControllerDiscard({ id: previewId });
    } catch (err) {
      throw await toNippyError(err);
    }
  }

  /** Lists the files a preview serves (live, or expired within grace). */
  async listPreviewFiles(
    previewId: string,
  ): Promise<{ path: string; size: number }[]> {
    try {
      return (
        await this.previews.previewsControllerListFiles({ id: previewId })
      ).files;
    } catch (err) {
      throw await toNippyError(err);
    }
  }

  /** Reads one preview file (manifest-gated, ≤1 MB). */
  async readPreviewFile(previewId: string, path: string): Promise<string> {
    try {
      return (
        await this.previews.previewsControllerFileContent({
          id: previewId,
          path,
        })
      ).content;
    } catch (err) {
      throw await toNippyError(err);
    }
  }

  /**
   * Makes a preview permanent: `name` mints a new site, `siteId` replaces an
   * existing site's content. The preview URL becomes a permanent redirect.
   */
  async promotePreview(
    previewId: string,
    target: { name?: string; siteId?: string },
  ): Promise<{
    siteId: string;
    subdomain: string;
    url: string;
    status: string;
    previewUrl: string;
  }> {
    try {
      return await this.previews.previewsControllerPromote({
        id: previewId,
        promotePreviewDto: { name: target.name, siteId: target.siteId },
      });
    } catch (err) {
      throw await toNippyError(err);
    }
  }

  /** Aborts a pending upload batch (site or, with previewBatch, preview). */
  async abortUpload(
    batchId: string,
    opts: { previewBatch?: boolean } = {},
  ): Promise<void> {
    try {
      if (opts.previewBatch) {
        await this.previews.previewsControllerAbortUpload({ batchId });
      } else {
        await this.uploads.authenticatedUploadsControllerAbort({ batchId });
      }
    } catch (err) {
      throw await toNippyError(err);
    }
  }

  /** The account's plan, limits, and live usage (quota envelope source). */
  async getSubscription(): Promise<APISubscriptionView> {
    try {
      return await this.billing.billingControllerGetSubscription();
    } catch (err) {
      throw await toNippyError(err);
    }
  }

  /**
   * PUTs each file's bytes to its presigned URL with the *exact*
   * Content-Type declared at init (finalize HEAD-verifies size + presence).
   * Bounded concurrency keeps memory flat on big folders.
   */
  private async pump(presigned: APIPresignedFile[], prepared: PreparedFile[]): Promise<void> {
    const byPath = new Map(prepared.map((f) => [f.path, f]));
    const queue = [...presigned];

    const worker = async (): Promise<void> => {
      for (let item = queue.shift(); item; item = queue.shift()) {
        const local = byPath.get(item.name);
        if (!local) {
          throw new NippyError(
            'unknown',
            `init returned an unexpected file "${item.name}" — aborting upload.`,
          );
        }
        const res = await fetch(item.uploadUrl, {
          method: 'PUT',
          headers: { 'Content-Type': local.contentType },
          body: local.bytes as unknown as BodyInit,
        });
        if (!res.ok) {
          throw new NippyError(
            'network',
            `Uploading "${item.name}" failed (HTTP ${res.status}) — nothing was published; retry the deploy.`,
          );
        }
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(PUT_CONCURRENCY, presigned.length) }, () => worker()),
    );
  }
}
