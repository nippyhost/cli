import { createInterface } from 'node:readline/promises';

import { Command } from 'commander';
import { NippyClient, NippyError } from '@nippy/publish-sdk';

import {
  API_BASE,
  clearToken,
  resolveToken,
  storeToken,
  TOKEN_PAGE,
  tokenSource,
} from './config';
import { collectFiles } from './files';
import { installMcp, runMcpServer } from './mcp/server';
import { loginViaBrowser, OAuthLoginError, openInBrowser } from './oauth-login';
import { VERSION } from './version';

const fail = (err: unknown, json: boolean): never => {
  const message = err instanceof Error ? err.message : String(err);
  const kind = err instanceof NippyError ? err.kind : 'unknown';
  if (json) {
    console.error(JSON.stringify({ ok: false, kind, error: message }));
  } else {
    console.error(`✗ ${message}`);
  }
  process.exit(1);
};

const requireClient = (json: boolean): NippyClient => {
  const token = resolveToken();
  if (!token) {
    fail(
      new NippyError(
        'auth',
        `Not logged in. Run \`nippy login\`, or set NIPPY_TOKEN (create one at ${TOKEN_PAGE}).`,
      ),
      json,
    );
  }
  return new NippyClient({
    token: token as string,
    baseUrl: API_BASE,
    userAgent: `nippy-cli/${VERSION}`,
  });
};

const program = new Command('nippy')
  .description('Publish sites to nippy.host — drop a folder, get a link.')
  .version(VERSION);

/** Validate a token (sites:read in one call), store it, and confirm. */
const finishLogin = async (token: string): Promise<void> => {
  const client = new NippyClient({ token, baseUrl: API_BASE, userAgent: `nippy-cli/${VERSION}` });
  try {
    await client.listSites();
  } catch (err) {
    fail(err, false);
  }
  const path = storeToken(token);
  console.log(`✓ Logged in — token stored in ${path} (chmod 600).`);
  console.log(`Manage or revoke this login any time at ${TOKEN_PAGE}.`);
};

/** The pre-OAuth flow, kept for headless/SSH machines: `nippy login --paste`. */
const pasteLogin = async (): Promise<void> => {
  const url = `${TOKEN_PAGE}?name=${encodeURIComponent(`CLI on ${process.env.HOSTNAME ?? require('node:os').hostname()}`)}&ref=cli`;
  console.log(`Opening ${url}`);
  console.log('Create a token with the "Deploy" preset, copy it, and paste it below.');
  await openInBrowser(url);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const token = (await rl.question('Token (nippy_…): ')).trim();
  rl.close();
  if (!token.startsWith('nippy_')) {
    fail(new NippyError('validation', 'That does not look like a Nippy token (nippy_…).'), false);
  }
  await finishLogin(token);
};

program
  .command('login')
  .description('Log in by approving in your browser (no copy-paste); --paste for the manual flow')
  .option('--paste', 'create a token on the dashboard and paste it (headless/SSH machines)')
  .action(async (opts: { paste?: boolean }) => {
    if (opts.paste) {
      await pasteLogin();
      return;
    }
    try {
      const token = await loginViaBrowser();
      await finishLogin(token);
    } catch (err) {
      const message = err instanceof OAuthLoginError ? err.message : String(err);
      fail(
        new NippyError('auth', `${message} On a headless machine, use \`nippy login --paste\`.`),
        false,
      );
    }
  });

program
  .command('logout')
  .description('Forget the stored token (does not revoke it server-side)')
  .action(() => {
    const removed = clearToken();
    console.log(removed ? '✓ Logged out.' : 'Nothing stored.');
    console.log(`Revoke tokens any time at ${TOKEN_PAGE}.`);
  });

program
  .command('whoami')
  .description('Show which credential is active and verify it works')
  .option('--json', 'machine-readable output')
  .action(async (opts: { json?: boolean }) => {
    const json = !!opts.json;
    const source = tokenSource();
    if (source === 'none') fail(new NippyError('auth', 'No credential — run `nippy login`.'), json);
    const client = requireClient(json);
    try {
      const sites = await client.listSites();
      const token = resolveToken() as string;
      const summary = {
        ok: true,
        tokenPrefix: `${token.slice(0, 14)}…`,
        source,
        sites: sites.length,
      };
      console.log(
        json
          ? JSON.stringify(summary)
          : `✓ Token ${summary.tokenPrefix} (${source}) — ${sites.length} site(s) visible.`,
      );
    } catch (err) {
      fail(err, json);
    }
  });

program
  .command('deploy')
  .description('Publish a folder, single file, or zip')
  .argument('[path]', 'what to publish', '.')
  .option('-s, --site <name>', 'target site name (created if missing)')
  .option('--new', 'always create a new site, never update')
  .option('--json', 'machine-readable output')
  .action(async (path: string, opts: { site?: string; new?: boolean; json?: boolean }) => {
    const json = !!opts.json;
    const client = requireClient(json);
    try {
      const files = collectFiles(path);
      if (files.length === 0) {
        fail(new NippyError('validation', `Nothing to publish in ${path}.`), json);
      }

      let result;
      const existing =
        opts.site && !opts.new ? await client.getSiteBySubdomain(opts.site) : undefined;
      if (existing) {
        result = await client.redeploySite(existing.id, files);
      } else {
        result = await client.createSite(files, { name: opts.site });
      }

      if (json) {
        console.log(JSON.stringify({ ok: true, updated: !!existing, ...result }));
      } else {
        console.log(
          `✓ ${existing ? 'Updated' : 'Published'} ${result.filesUploaded} file(s) → ${result.url}`,
        );
        if (result.status === 'inactive') {
          console.log(
            "  Note: the site is saved but not live — you're at the plan's live-site limit. Manage sites at https://nippy.host/dashboard.",
          );
        }
      }
    } catch (err) {
      fail(err, json);
    }
  });

const sites = program.command('sites').description('List and inspect your sites');

sites
  .command('ls', { isDefault: true })
  .description('List sites')
  .option('--json', 'machine-readable output')
  .action(async (opts: { json?: boolean }) => {
    const json = !!opts.json;
    const client = requireClient(json);
    try {
      const all = await client.listSites();
      if (json) {
        console.log(
          JSON.stringify(
            all.map((s) => ({
              id: s.id,
              subdomain: s.subdomain,
              status: s.status,
              url: `https://${s.subdomain}.nippy.site`,
            })),
          ),
        );
        return;
      }
      if (all.length === 0) {
        console.log('No sites yet — `nippy deploy <path> --site <name>` publishes one.');
        return;
      }
      for (const s of all) {
        console.log(`${s.status.padEnd(9)} https://${s.subdomain}.nippy.site`);
      }
    } catch (err) {
      fail(err, json);
    }
  });

sites
  .command('info <name>')
  .description('Show a site’s files and details')
  .option('--json', 'machine-readable output')
  .action(async (name: string, opts: { json?: boolean }) => {
    const json = !!opts.json;
    const client = requireClient(json);
    try {
      const site = await client.getSiteBySubdomain(name);
      if (!site) fail(new NippyError('not-found', `No site named "${name}".`), json);
      const files = await client.listSiteFiles(site!.id);
      if (json) {
        console.log(JSON.stringify({ ...site, files }));
        return;
      }
      console.log(`https://${site!.subdomain}.nippy.site (${site!.status})`);
      for (const f of files) console.log(`  ${String(f.size).padStart(10)}  ${f.path}`);
    } catch (err) {
      fail(err, json);
    }
  });

program
  .command('open <name>')
  .description('Open a site in the browser')
  .action(async (name: string) => {
    await openInBrowser(`https://${name}.nippy.site`);
  });

const mcp = program.command('mcp').description('Model Context Protocol server for AI assistants');

mcp
  .command('serve', { isDefault: true })
  .description('Run the MCP server on stdio (assistants launch this for you)')
  .action(async () => {
    await runMcpServer();
  });

mcp
  .command('install')
  .description('Write the Nippy MCP server into an assistant’s config')
  .option('--client <client>', 'claude-code | claude-desktop | cursor', 'claude-desktop')
  .action(async (opts: { client: string }) => {
    await installMcp(opts.client);
  });

void program.parseAsync(process.argv);
