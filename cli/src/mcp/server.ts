import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  decodeMcpFiles,
  NippyClient,
  NippyError,
  type McpToolFile,
} from '@nippy/publish-sdk';

import { API_BASE, resolveToken, storeToken, TOKEN_PAGE } from '../config';
import { loginViaBrowser } from '../oauth-login';
import { VERSION } from '../version';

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
        .describe('File content: UTF-8 text, or base64 when encoding is "base64"'),
      encoding: z
        .enum(['utf8', 'base64'])
        .optional()
        .describe(
          'Set "base64" for binary files (images, PDFs, fonts). Inline limits: 4 MB decoded per file, 12 MB per call — deploy bigger files with the CLI (nippy deploy).',
        ),
    }),
  )
  .min(1);

export const buildServer = (client: NippyClient): McpServer => {
  const server = new McpServer({ name: 'nippy', version: VERSION });

  server.registerTool(
    'publish_site',
    {
      title: 'Publish a new site',
      annotations: ADDS,
      description:
        'Publish files as a new website on nippy.site. Returns the live URL (no expiry). ' +
        'For a single-page artifact, pass one file named index.html. Small binaries ' +
        '(images, PDFs) go inline with encoding="base64". ' +
        'The free plan hosts 1 live site (25 MB); errors state limits honestly — relay them.',
      inputSchema: {
        files: filesShape,
        name: z
          .string()
          .optional()
          .describe('Requested address, e.g. "my-thing" → my-thing.nippy.site. Auto-suggested if omitted; may come back suffixed if taken.'),
      },
    },
    async ({ files, name }) => {
      try {
        const result = await client.createSite(
          decodeMcpFiles(files as McpToolFile[]),
          { name },
        );
        return asText({
          url: result.url,
          siteId: result.siteId,
          status: result.status,
          note:
            result.status === 'inactive'
              ? 'Saved but not live: the account is at its plan’s live-site limit.'
              : 'Live now. The link does not expire.',
        });
      } catch (err) {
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
      inputSchema: {
        siteId: z.string().describe('Site id from publish_site or list_sites'),
        files: filesShape.optional(),
        deletePaths: z.array(z.string()).optional(),
      },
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
        if (files?.length) {
          await client.appendFiles(siteId, decodeMcpFiles(files as McpToolFile[]));
        }
        if (deletePaths?.length) {
          await client.deleteFiles(siteId, deletePaths);
        }
        return asText({
          url: `https://${site.subdomain}.nippy.site`,
          note: 'Updated in place — same URL.',
        });
      } catch (err) {
        return asError(err);
      }
    },
  );

  server.registerTool(
    'list_sites',
    {
      title: 'List sites',
      annotations: READS,
      description:
        'List the sites in this Nippy account with their URLs and status.',
      inputSchema: {},
    },
    async () => {
      try {
        const sites = await client.listSites();
        return asText(
          sites.map((s) => ({
            siteId: s.id,
            url: `https://${s.subdomain}.nippy.site`,
            status: s.status,
          })),
        );
      } catch (err) {
        return asError(err);
      }
    },
  );

  server.registerTool(
    'get_site_files',
    {
      title: 'List site files',
      annotations: READS,
      description: 'List the files currently on a site.',
      inputSchema: { siteId: z.string() },
    },
    async ({ siteId }) => {
      try {
        return asText(await client.listSiteFiles(siteId));
      } catch (err) {
        return asError(err);
      }
    },
  );

  server.registerTool(
    'read_site_file',
    {
      title: 'Read a site file',
      annotations: READS,
      description:
        'Read a text file from a site (≤1 MB) — useful before editing it with update_site.',
      inputSchema: { siteId: z.string(), path: z.string() },
    },
    async ({ siteId, path }) => {
      try {
        return asText(await client.readSiteFile(siteId, path));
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
      inputSchema: { name: z.string() },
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
      inputSchema: {
        siteId: z.string(),
        metaTitle: z.string().nullable().optional(),
        metaDescription: z.string().nullable().optional(),
      },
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
      inputSchema: { siteId: z.string(), password: z.string().min(1) },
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
      inputSchema: { siteId: z.string() },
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
      inputSchema: { siteId: z.string(), indexable: z.boolean() },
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
      inputSchema: {
        siteId: z.string(),
        from: z.string().describe('ISO date, e.g. 2026-06-01'),
        to: z.string().describe('ISO date, e.g. 2026-07-01'),
      },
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
