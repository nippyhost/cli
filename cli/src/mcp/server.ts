import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';

import { McpServer, type ToolAnnotations } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import {
  resolveMcpFiles,
  NippyClient,
  NippyError,
  type LocalFile,
  type McpToolFile,
} from '@nippy/publish-sdk';

import { API_BASE, resolveToken, storeToken, TOKEN_PAGE } from '../config';
import { loginViaBrowser } from '../oauth-login';
import { VERSION } from '../version';

/**
 * The local stdio twin of the hosted connector
 * (`apps/backend/src/mcp/remote-tools.ts`) — tool names, descriptions,
 * envelope shape, and refusal guidance mirror it; keep the two in step when
 * either changes. Known divergences: no presigned start/finalize/abort trio
 * (local deploys of big folders go through `nippy deploy`), `sourceUrl`
 * may reach localhost — it fetches from the user's own machine, so the
 * hosted SSRF rules would only break dev-server workflows here — and no
 * `_meta.ui` app resources (the hosted server's ui-app.ts): Claude Code
 * does not render MCP Apps.
 */
const WEB_BASE = 'https://nippy.host';

/**
 * Every tool returns text content; errors come back as `isError` text the
 * assistant can relay verbatim — plan limits and scope gaps included. The
 * platform enforces plans server-side; nothing here second-guesses it.
 */
const asText = (value: unknown) => ({
  content: [
    {
      type: 'text' as const,
      text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
    },
  ],
  // Envelope parity with the hosted server: object results double as
  // structuredContent so structured-output clients skip re-parsing.
  ...(typeof value === 'object' && value !== null && !Array.isArray(value)
    ? { structuredContent: value as Record<string, unknown> }
    : {}),
});

const asError = (err: unknown) => ({
  isError: true,
  content: [
    {
      type: 'text' as const,
      text: err instanceof Error ? err.message : String(err),
    },
  ],
});

/**
 * Annotation presets — keep in step with the hosted server's copy in the
 * monorepo (`apps/backend/src/mcp/remote-tools.ts`). Spec defaults for
 * omitted fields are the conservative ones (destructive, open-world), so
 * additive writes say `destructiveHint: false` explicitly; every tool
 * operates only on the caller's Nippy account, hence `openWorldHint: false`.
 */
const READS: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };

/**
 * list_sites overview truncation — keep in step with the hosted server's
 * LIST_GROUP_LIMIT in `apps/backend/src/mcp/remote-tools.ts`.
 */
const LIST_GROUP_LIMIT = 10;

/**
 * Prefill for the promote name field — the preview URL's slug minus its
 * numeric suffix (mirror of the hosted server's suggestedNameFromSlug).
 * Availability is not implied.
 */
const suggestedNameFromUrl = (url: string): string => {
  try {
    return new URL(url).hostname.split('.')[0].replace(/-\d+$/, '');
  } catch {
    return '';
  }
};
const ADDS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
};
// Reversible setting: same call twice lands the same state.
const SETS: ToolAnnotations = { ...ADDS, idempotentHint: true };
// Can overwrite or delete existing site content irreversibly.
const OVERWRITES: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: false,
};

const filesShape = z
  .array(
    z.object({
      path: z.string().describe('Relative path within the site, e.g. "index.html"'),
      content: z
        .string()
        .optional()
        .describe(
          'File content: UTF-8 text, or base64 when encoding is "base64". Omit when passing sourceUrl.',
        ),
      sourceUrl: z
        .string()
        .optional()
        .describe(
          'http(s) URL to fetch this file from (max 25 MB) — skips inline token cost for existing assets. Pass exactly one of content or sourceUrl.',
        ),
      encoding: z
        .enum(['utf8', 'base64'])
        .optional()
        .describe(
          'Set "base64" for binary files (images, PDFs, fonts). Inline limits: 4 MB decoded per file, 12 MB per call — deploy bigger files with the CLI (nippy deploy).',
        ),
      sha256: z
        .string()
        .optional()
        .describe(
          'Optional SHA-256 (hex) of the decoded bytes; verified before publishing, mismatches are rejected with both hashes',
        ),
    }),
  )
  .min(1);

/**
 * Upgrade links are plain web URLs — auth happens in the user's browser
 * session, never via the token. The `ref` tag feeds channel attribution.
 */
const upgradeUrl = (ref: string): string =>
  `${WEB_BASE}/settings/billing?ref=${ref}`;
const DASHBOARD_URL = `${WEB_BASE}/dashboard`;

const minutesUntil = (iso: Date | string | null): number | null =>
  iso === null
    ? null
    : Math.max(
        0,
        Math.round((new Date(iso).getTime() - Date.now()) / 60_000),
      );

/** Per-file receipt carried in publish/update responses. */
const fileSummaries = (files: LocalFile[]) =>
  files.map((f) => {
    const bytes =
      typeof f.content === 'string'
        ? Buffer.from(f.content, 'utf8')
        : Buffer.from(f.content);
    return {
      path: f.path,
      bytes: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  });

export const buildServer = (client: NippyClient): McpServer => {
  const server = new McpServer(
    { name: 'nippy', version: VERSION },
    {
      // The tool list is static per release (fixed registration order), so
      // let 2026-era clients cache it for an hour instead of re-listing.
      cacheHints: {
        'tools/list': { ttlMs: 3_600_000, cacheScope: 'private' },
      },
    },
  );

  /**
   * Best-effort quota snapshot, fetched AFTER the action so counts reflect
   * the new state. Never fails the enclosing call.
   */
  const accountBlock = async () => {
    try {
      const sub = await client.getSubscription();
      return {
        plan: sub.plan,
        siteSlots: { used: sub.usage.sites, limit: sub.limits.sites },
        activePreviews: {
          used: sub.usage.activePreviews,
          limit: sub.limits.previews,
        },
      };
    } catch {
      return undefined;
    }
  };

  const previewView = (p: {
    id: string;
    url: string;
    status: string;
    expiresAt: Date | null;
  }) => ({
    previewId: p.id,
    url: p.url,
    status: p.status,
    expiresAt: p.expiresAt,
    expiresInMinutes: minutesUntil(p.expiresAt),
  });

  server.registerTool(
    'publish_site',
    {
      title: 'Publish a new site',
      annotations: ADDS,
      description:
        'Publish files as a new PERMANENT website on nippy.site — returns the live URL, no expiry. ' +
        'Use only when the user clearly wants a lasting result; for drafts, iterations, or ' +
        'unclear intent, publish_preview is the right verb (cheap to discard, easy to keep). ' +
        'For a single-page artifact, pass one file named index.html. Small binaries ' +
        '(images, PDFs) go inline with encoding="base64". ' +
        'The free plan hosts 1 live site (25 MB); errors state limits honestly — relay them.',
      inputSchema: z.object({
        files: filesShape,
        name: z
          .string()
          .optional()
          .describe('Requested address, e.g. "my-thing" → my-thing.nippy.site. Auto-suggested if omitted; may come back suffixed if taken.'),
      }),
    },
    async ({ files, name }) => {
      try {
        let resolved: LocalFile[];
        try {
          resolved = await resolveMcpFiles(files as McpToolFile[]);
        } catch (err) {
          return asError(err);
        }
        const result = await client.createSite(resolved, { name });
        return asText({
          kind: 'site',
          url: result.url,
          siteId: result.siteId,
          status: result.status,
          files: fileSummaries(resolved),
          account: await accountBlock(),
          actions: { dashboardUrl: DASHBOARD_URL },
          note:
            result.status === 'inactive'
              ? 'Saved but not live: the account is at its plan’s live-site limit.'
              : 'Live now. The link does not expire.',
        });
      } catch (err) {
        // Refusal-as-guidance: a full slot is a fork in the road, not a wall.
        if (
          err instanceof NippyError &&
          err.kind === 'plan-limit' &&
          err.details.dimension === 'sites'
        ) {
          return asText({
            error: 'site_slots_full',
            message: err.message,
            account: await accountBlock(),
            actions: {
              upgradeUrl: upgradeUrl('mcp-slotfull'),
              dashboardUrl: DASHBOARD_URL,
            },
            note:
              'Three ways forward: publish a temporary preview instead (publish_preview — no slot needed), upgrade for more site slots, or update an existing site in place (update_site).',
          });
        }
        return asError(err);
      }
    },
  );

  server.registerTool(
    'publish_preview',
    {
      title: 'Publish a temporary preview',
      annotations: ADDS,
      description:
        'Publish files as a TEMPORARY preview at a random <slug>.preview.nippy.site address. ' +
        'It serves for 24 hours; every update_preview resets the clock and keeps the same URL — ' +
        'prefer updating an existing preview over minting a new one, unless the user asks for a ' +
        'fresh address. Use this for drafts, iterations, and unclear intent: when unsure between ' +
        'site and preview, a preview is the cheap mistake — tell the user how to make it ' +
        'permanent, or ask. Free accounts hold up to 5 active previews; paid plans have no cap.',
      inputSchema: z.object({ files: filesShape }),
    },
    async ({ files }) => {
      try {
        let resolved: LocalFile[];
        try {
          resolved = await resolveMcpFiles(files as McpToolFile[]);
        } catch (err) {
          return asError(err);
        }
        const result = await client.createPreview(resolved);
        return asText({
          kind: 'preview',
          previewId: result.previewId,
          url: result.url,
          expiresAt: result.expiresAt,
          expiresInMinutes: minutesUntil(result.expiresAt),
          suggestedName: suggestedNameFromUrl(result.url),
          files: fileSummaries(resolved),
          account: await accountBlock(),
          actions: { dashboardUrl: DASHBOARD_URL },
          note:
            'Temporary preview — it expires in 24 hours; updating it (update_preview) resets the clock and keeps the same URL. Make it permanent with promote.',
        });
      } catch (err) {
        // Cap refusal lists the previews holding the cap, with expiry times,
        // so the agent can act (update/discard/upgrade) without extra calls.
        if (
          err instanceof NippyError &&
          err.kind === 'plan-limit' &&
          err.details.dimension === 'previews'
        ) {
          const active = await client.listPreviews().catch(() => []);
          return asText({
            error: 'preview_cap_reached',
            message: err.message,
            activePreviews: active.map(previewView),
            account: await accountBlock(),
            actions: {
              upgradeUrl: upgradeUrl('mcp-preview-cap'),
              dashboardUrl: DASHBOARD_URL,
            },
            note:
              'Update one of the previews above in place (update_preview — same URL, fresh 24 hours), discard one you no longer need (discard_preview), or upgrade — paid plans have unlimited active previews.',
          });
        }
        return asError(err);
      }
    },
  );

  server.registerTool(
    'update_site',
    {
      title: 'Update a site in place',
      annotations: OVERWRITES,
      description:
        'Update files on an existing site in place — the URL stays the same. ' +
        'Only the listed files change; pass deletePaths to remove files. Small ' +
        'binaries go inline with encoding="base64".',
      inputSchema: z.object({
        siteId: z.string().describe('Site id from publish_site or list_sites'),
        files: filesShape.optional(),
        deletePaths: z.array(z.string()).optional(),
      }),
    },
    async ({ siteId, files, deletePaths }) => {
      try {
        if (!files?.length && !deletePaths?.length) {
          throw new NippyError('validation', 'Nothing to change — pass files and/or deletePaths.');
        }
        // Surgical update: upsert the given files, then remove the given
        // paths in a deletes-only revision. Everything else is untouched.
        const site = (await client.listSites()).find((s) => s.id === siteId);
        if (!site) throw new NippyError('not-found', `No site with id ${siteId}.`);
        if (deletePaths?.length) {
          const remote = new Set((await client.listSiteFiles(siteId)).map((f) => f.path));
          const missing = deletePaths.filter((p) => !remote.has(p));
          if (missing.length) {
            throw new NippyError(
              'validation',
              `Site has no file(s) ${missing.map((m) => `"${m}"`).join(', ')} to delete.`,
            );
          }
        }
        const resolved = files?.length
          ? await resolveMcpFiles(files as McpToolFile[])
          : [];
        if (resolved.length) {
          await client.appendFiles(siteId, resolved);
        }
        if (deletePaths?.length) {
          await client.deleteFiles(siteId, deletePaths);
        }
        return asText({
          kind: 'site',
          siteId,
          url: `https://${site.subdomain}.nippy.site`,
          files: fileSummaries(resolved),
          account: await accountBlock(),
          note: 'Updated in place — same URL.',
        });
      } catch (err) {
        return asError(err);
      }
    },
  );

  server.registerTool(
    'update_preview',
    {
      title: 'Update a preview in place',
      annotations: OVERWRITES,
      description:
        'Update files on an existing preview — same URL, and its 24-hour clock resets. Only the ' +
        'listed files change; pass deletePaths to remove files. Prefer this over publishing a ' +
        'new preview when iterating.',
      inputSchema: z.object({
        previewId: z
          .string()
          .describe('Preview id from publish_preview or list_sites'),
        files: filesShape.optional(),
        deletePaths: z.array(z.string()).optional(),
      }),
    },
    async ({ previewId, files, deletePaths }) => {
      try {
        if (!files?.length && !deletePaths?.length) {
          throw new NippyError('validation', 'Nothing to change — pass files and/or deletePaths.');
        }
        const resolved = files?.length
          ? await resolveMcpFiles(files as McpToolFile[])
          : [];
        const result = await client.updatePreview(
          previewId,
          resolved,
          deletePaths ?? [],
        );
        return asText({
          kind: 'preview',
          previewId: result.previewId,
          url: result.url,
          expiresAt: result.expiresAt,
          expiresInMinutes: minutesUntil(result.expiresAt),
          suggestedName: suggestedNameFromUrl(result.url),
          files: fileSummaries(resolved),
          account: await accountBlock(),
          note: 'Updated in place — same URL, fresh 24 hours.',
        });
      } catch (err) {
        // Expired previews are read-only during grace (rescue, not iteration).
        if (
          err instanceof NippyError &&
          err.details.code === 'PREVIEW_EXPIRED'
        ) {
          return asText({
            error: 'preview_expired',
            message: err.message,
            account: await accountBlock(),
            actions: { dashboardUrl: DASHBOARD_URL },
            note:
              'Expired previews cannot be updated. Its files are still readable (get_site_files / read_site_file with previewId) — republish them as a new preview (publish_preview) or as a permanent site (publish_site).',
          });
        }
        return asError(err);
      }
    },
  );

  server.registerTool(
    'promote',
    {
      title: 'Make a preview permanent',
      annotations: OVERWRITES,
      description:
        'Make a preview permanent. Pass name to mint a NEW site from its files (slot-gated), or ' +
        'siteId to replace an EXISTING site\u2019s content wholesale (address and settings ' +
        'unchanged) — exactly one of the two. The preview URL keeps working as a permanent ' +
        'redirect to the site. Works on live previews and on expired ones still in their grace ' +
        'window.',
      inputSchema: z.object({
        previewId: z
          .string()
          .describe('Preview id from publish_preview or list_sites'),
        name: z
          .string()
          .optional()
          .describe('Name for the new site, e.g. "my-thing" → my-thing.nippy.site (may come back suffixed)'),
        siteId: z
          .string()
          .optional()
          .describe('Existing site whose content the preview replaces'),
      }),
    },
    async ({ previewId, name, siteId }) => {
      try {
        const done = await client.promotePreview(previewId, { name, siteId });
        return asText({
          kind: 'site',
          siteId: done.siteId,
          url: done.url,
          status: done.status,
          previewUrl: done.previewUrl,
          account: await accountBlock(),
          actions: { dashboardUrl: DASHBOARD_URL },
          note:
            done.status === 'inactive'
              ? "Promoted, but not live: the account is at its plan's live-site limit. The preview URL redirects to the site once it serves."
              : 'Permanent now — the site has no expiry, and the old preview URL redirects to it.',
        });
      } catch (err) {
        // A full slot at mode A is the plan's structured 402 fork.
        if (
          err instanceof NippyError &&
          err.kind === 'plan-limit' &&
          err.details.dimension === 'sites'
        ) {
          return asText({
            error: 'site_slots_full',
            message: err.message,
            account: await accountBlock(),
            actions: {
              upgradeUrl: upgradeUrl('mcp-promote-402'),
              dashboardUrl: DASHBOARD_URL,
            },
            note:
              'The preview is untouched and still promotable. Either upgrade for more site slots, or promote into an existing site instead (pass siteId to replace its content).',
          });
        }
        return asError(err);
      }
    },
  );

  server.registerTool(
    'discard_preview',
    {
      title: 'Discard a preview',
      annotations: OVERWRITES,
      description:
        'Discard a preview immediately — its URL stops serving and its files are deleted. ' +
        'Previews also expire on their own after 24 hours, so this is only needed to free a ' +
        'cap slot early or retire a shared link.',
      inputSchema: z.object({
        previewId: z
          .string()
          .describe('Preview id from publish_preview or list_sites'),
      }),
    },
    async ({ previewId }) => {
      try {
        await client.discardPreview(previewId);
        return asText({
          account: await accountBlock(),
          note: 'Preview discarded — the URL stops serving within about a minute.',
        });
      } catch (err) {
        return asError(err);
      }
    },
  );

  server.registerTool(
    'list_sites',
    {
      title: 'List sites and previews',
      annotations: READS,
      description:
        'Combined OVERVIEW of everything published from this Nippy account, in two groups: ' +
        'permanent sites (no expiry) and temporary previews (expiry times shown). Each group ' +
        'is truncated to the first 10, with totals — for a complete list of one kind, use ' +
        'list_permanent_sites or list_previews.',
      inputSchema: z.object({}),
    },
    async () => {
      try {
        const [allSites, allPreviews, account] = await Promise.all([
          client.listSites(),
          client.listPreviews(),
          accountBlock(),
        ]);
        const sites = allSites.map((s) => ({
          siteId: s.id,
          url: `https://${s.subdomain}.nippy.site`,
          status: s.status,
        }));
        const previews = allPreviews.map(previewView);
        const truncated =
          sites.length > LIST_GROUP_LIMIT ||
          previews.length > LIST_GROUP_LIMIT;
        return asText({
          sites: sites.slice(0, LIST_GROUP_LIMIT),
          sitesTotal: sites.length,
          previews: previews.slice(0, LIST_GROUP_LIMIT),
          previewsTotal: previews.length,
          account,
          ...(truncated
            ? {
                note: `Overview truncated to the first ${LIST_GROUP_LIMIT} per group — list_permanent_sites and list_previews return complete lists.`,
              }
            : {}),
        });
      } catch (err) {
        return asError(err);
      }
    },
  );

  server.registerTool(
    'list_permanent_sites',
    {
      title: 'List permanent sites only',
      annotations: READS,
      description:
        'COMPLETE list of the permanent sites on this Nippy account (no expiry) — previews ' +
        'are not included. For a combined overview of sites and previews, use list_sites.',
      inputSchema: z.object({}),
    },
    async () => {
      try {
        const [allSites, account] = await Promise.all([
          client.listSites(),
          accountBlock(),
        ]);
        return asText({
          sites: allSites.map((s) => ({
            siteId: s.id,
            url: `https://${s.subdomain}.nippy.site`,
            status: s.status,
          })),
          sitesTotal: allSites.length,
          account,
        });
      } catch (err) {
        return asError(err);
      }
    },
  );

  server.registerTool(
    'list_previews',
    {
      title: 'List previews only',
      annotations: READS,
      description:
        'COMPLETE list of the temporary previews on this Nippy account, with expiry times — ' +
        'permanent sites are not included. For a combined overview of sites and previews, ' +
        'use list_sites.',
      inputSchema: z.object({}),
    },
    async () => {
      try {
        const [allPreviews, account] = await Promise.all([
          client.listPreviews(),
          accountBlock(),
        ]);
        return asText({
          previews: allPreviews.map(previewView),
          previewsTotal: allPreviews.length,
          account,
        });
      } catch (err) {
        return asError(err);
      }
    },
  );

  server.registerTool(
    'get_site_files',
    {
      title: 'List site or preview files',
      annotations: READS,
      description:
        'List the files currently on a site (siteId) or a preview (previewId) — pass exactly one.',
      inputSchema: z.object({
        siteId: z.string().optional(),
        previewId: z
          .string()
          .optional()
          .describe('Preview id, to list a preview instead of a site'),
      }),
    },
    async ({ siteId, previewId }) => {
      try {
        if (Boolean(siteId) === Boolean(previewId)) {
          throw new NippyError('validation', 'Pass exactly one of siteId or previewId.');
        }
        return asText(
          siteId
            ? await client.listSiteFiles(siteId)
            : await client.listPreviewFiles(previewId as string),
        );
      } catch (err) {
        return asError(err);
      }
    },
  );

  server.registerTool(
    'read_site_file',
    {
      title: 'Read a site or preview file',
      annotations: READS,
      description:
        'Read a text file (≤1 MB) from a site (siteId) or a preview (previewId) — pass exactly ' +
        'one. Useful before editing with update_site / update_preview.',
      inputSchema: z.object({
        siteId: z.string().optional(),
        previewId: z
          .string()
          .optional()
          .describe('Preview id, to read from a preview instead of a site'),
        path: z.string(),
      }),
    },
    async ({ siteId, previewId, path }) => {
      try {
        if (Boolean(siteId) === Boolean(previewId)) {
          throw new NippyError('validation', 'Pass exactly one of siteId or previewId.');
        }
        return asText(
          siteId
            ? await client.readSiteFile(siteId, path)
            : await client.readPreviewFile(previewId as string, path),
        );
      } catch (err) {
        return asError(err);
      }
    },
  );

  server.registerTool(
    'check_site_name',
    {
      title: 'Check site-name availability',
      annotations: READS,
      description:
        'Check whether a site name (subdomain of nippy.site) is available.',
      inputSchema: z.object({ name: z.string() }),
    },
    async ({ name }) => {
      try {
        return asText(await client.checkName(name));
      } catch (err) {
        return asError(err);
      }
    },
  );

  server.registerTool(
    'set_site_meta',
    {
      title: 'Set SEO metadata',
      annotations: SETS,
      description: 'Set the SEO title/description of a site (paid plans).',
      inputSchema: z.object({
        siteId: z.string(),
        metaTitle: z.string().nullable().optional(),
        metaDescription: z.string().nullable().optional(),
      }),
    },
    async ({ siteId, metaTitle, metaDescription }) => {
      try {
        await client.setMeta(siteId, { metaTitle, metaDescription });
        return asText('Meta updated.');
      } catch (err) {
        return asError(err);
      }
    },
  );

  server.registerTool(
    'set_site_password',
    {
      title: 'Set a site password',
      annotations: SETS,
      description:
        'Password-protect a site (paid plans). Visitors need the password to view it.',
      inputSchema: z.object({
        siteId: z.string(),
        password: z.string().min(1),
      }),
    },
    async ({ siteId, password }) => {
      try {
        await client.setPassword(siteId, password);
        return asText('Password set.');
      } catch (err) {
        return asError(err);
      }
    },
  );

  server.registerTool(
    'remove_site_password',
    {
      title: 'Remove a site password',
      annotations: SETS,
      description: 'Remove a site’s password protection.',
      inputSchema: z.object({ siteId: z.string() }),
    },
    async ({ siteId }) => {
      try {
        await client.removePassword(siteId);
        return asText('Password removed.');
      } catch (err) {
        return asError(err);
      }
    },
  );

  server.registerTool(
    'set_search_indexing',
    {
      title: 'Set search-engine indexing',
      annotations: SETS,
      description:
        'Allow or disallow search engines indexing a site (opt-out is a paid feature).',
      inputSchema: z.object({ siteId: z.string(), indexable: z.boolean() }),
    },
    async ({ siteId, indexable }) => {
      try {
        await client.setIndexable(siteId, indexable);
        return asText(indexable ? 'Search engines allowed.' : 'Search engines disallowed.');
      } catch (err) {
        return asError(err);
      }
    },
  );

  server.registerTool(
    'get_site_analytics',
    {
      title: 'Get site analytics',
      annotations: READS,
      description:
        'Visitor analytics for a site over an ISO date range (paid plans).',
      inputSchema: z.object({
        siteId: z.string(),
        from: z.string().describe('ISO date, e.g. 2026-06-01'),
        to: z.string().describe('ISO date, e.g. 2026-07-01'),
      }),
    },
    async ({ siteId, from, to }) => {
      try {
        return asText(await client.getAnalytics(siteId, { from, to }));
      } catch (err) {
        return asError(err);
      }
    },
  );

  return server;
};

export const runMcpServer = async (): Promise<void> => {
  const token = resolveToken();
  if (!token) {
    console.error(
      `nippy mcp: no credential. Set NIPPY_TOKEN or run \`nippy login\` first (tokens: ${TOKEN_PAGE}).`,
    );
    process.exit(1);
  }
  const client = new NippyClient({
    token,
    baseUrl: API_BASE,
    userAgent: `nippy-mcp/${VERSION}`,
  });
  await buildServer(client).connect(new StdioServerTransport());
};

/** Writes the server entry into an assistant's MCP config. */
export const installMcp = async (clientName: string): Promise<void> => {
  let token = resolveToken();
  if (!token) {
    // Browser-approval first (same consent screen as the claude.ai
    // connector); paste stays as the headless/SSH fallback.
    try {
      token = await loginViaBrowser();
      storeToken(token);
      console.log('✓ Logged in via browser approval.');
    } catch (err) {
      console.log(err instanceof Error ? err.message : String(err));
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      console.log(`Fallback: create a token at ${TOKEN_PAGE} (Deploy preset) and paste it.`);
      token = (await rl.question('Token (nippy_…): ')).trim();
      rl.close();
      if (!token.startsWith('nippy_')) {
        console.error('That does not look like a Nippy token.');
        process.exit(1);
      }
      storeToken(token);
    }
  }

  const entry = {
    command: 'npx',
    args: ['-y', '@nippyhost/cli', 'mcp', 'serve'],
    env: { NIPPY_TOKEN: token },
  };

  const writeJsonConfig = (path: string, key: 'mcpServers') => {
    mkdirSync(join(path, '..'), { recursive: true });
    const existing = existsSync(path)
      ? (JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>)
      : {};
    const servers = (existing[key] as Record<string, unknown> | undefined) ?? {};
    servers['nippy'] = entry;
    existing[key] = servers;
    writeFileSync(path, `${JSON.stringify(existing, null, 2)}\n`);
    console.log(`✓ Added the "nippy" MCP server to ${path}`);
  };

  switch (clientName) {
    case 'claude-desktop': {
      const path =
        process.platform === 'darwin'
          ? join(homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
          : process.platform === 'win32'
            ? join(process.env.APPDATA ?? '', 'Claude', 'claude_desktop_config.json')
            : join(homedir(), '.config', 'Claude', 'claude_desktop_config.json');
      writeJsonConfig(path, 'mcpServers');
      console.log('Restart Claude Desktop to pick it up.');
      break;
    }
    case 'cursor':
      writeJsonConfig(join(homedir(), '.cursor', 'mcp.json'), 'mcpServers');
      break;
    case 'claude-code': {
      const { execSync } = await import('node:child_process');
      try {
        execSync(
          `claude mcp add nippy --scope user --env NIPPY_TOKEN=${token} -- npx -y @nippyhost/cli mcp serve`,
          { stdio: 'inherit' },
        );
      } catch {
        console.error(
          'Could not run `claude mcp add` — is Claude Code installed? Manual command:\n' +
            `  claude mcp add nippy --scope user --env NIPPY_TOKEN=<token> -- npx -y @nippyhost/cli mcp serve`,
        );
        process.exit(1);
      }
      break;
    }
    default:
      console.error(`Unknown client "${clientName}". Use claude-code, claude-desktop, or cursor.`);
      process.exit(1);
  }
};
