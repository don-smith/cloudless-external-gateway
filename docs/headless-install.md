# Install External Gateway on a headless Linux Host

Use this guide to install External Gateway on a headless Cloudless
Installation, and set it up in each Workspace. When you finish, external agents
on the same machine can call Workspace tools through `~/.local/bin/cdls`.

One setup command does the work, from an answers file.
[Headless onboarding](headless-onboarding.md) explains each request that setup
sends, and the requests setup never sends: verify, rotate, disconnect, repair,
and the error codes.

> [!NOTE]
> This sequence was verified on Ubuntu 26.04 x86_64 on 2026-11-21, with
> External Gateway 1.1.0 in two Workspaces. Other x86_64 Linux distributions
> with systemd and glibc are expected to work but are not verified.

## Prerequisite: a running headless Host

You need a running headless Cloudless Host on the target machine that has
joined at least one Workspace. Complete the Host guide, "Install headless
Cloudless on Linux" (`docs/headless/install-linux.md` in the Cloudless
repository), through "Run setup", with a Workspace Invitation, first. Host setup
prints the Workspace name and ID on its `workspace:` line.

Run the Host, the Gateway, `cdls`, and every external agent that uses `cdls`
under the same unprivileged OS account. The Gateway resolves that account's
home directory with `getent passwd "$(id -u)"` and never reads `HOME`.

## Set up with an answers file

`external-gateway-setup` installs the Package, installs `cdls`, starts the
listener, connects the Workspace, and sets the tool selection, from one answers
file. It reads the current state first and changes only what differs, so you
can run it again at any time. It needs `python3` 3.11 or later and no secret.

1. Install the latest release's headless build and its setup command. You
   need `curl`, `unzip` and `sha256sum`:

   ```sh
   curl -fsSL https://raw.githubusercontent.com/don-smith/cloudless-package-ci/main/install-package.sh | sh -s cloudless-external-gateway --headless
   ```

   The script checks the download against the release's `SHA256SUMS`, then
   writes the Package Directory
   `~/cloudless/headless/packages/team.cloudless.external-gateway/` and the
   setup command `~/cloudless/headless/packages/external-gateway-setup`. It asks
   before it creates `~/cloudless/headless/packages`; add `--yes` to skip the
   question. To install a particular release, add `--version <x.y.z>`.

   The Gateway checks every directory above its own executable: each one must
   be owned by you or by `root`, must not be group- or other-writable, and must
   not be a symbolic link. The script creates its folders private to you and
   warns about any directory above them that is group- or other-writable, which
   is common under Ubuntu's default `0002` umask. Fix each one it names with
   `chmod go-w <dir>`. Do not edit any file inside the Package Directory; the
   Host checks the declared sizes and digests.

   To build from source instead, see [Build from source](#build-from-source).

2. Write the answers template, then fill it in:

   ```sh
   ~/cloudless/headless/packages/external-gateway-setup --print-template ~/gateway-answers.toml
   ```

   - Set `workspace` to the Workspace name as shown in the desktop app, or its
     ID. Both are on the `workspace:` line of Host setup. Setup stops with exit
     2 when no Workspace matches, or when a name matches more than one, and
     lists the candidate IDs; set `workspace` to one of them. An older answers
     file that sets `workspace_id` (an ID only) still works; set one of the two
     keys, not both.
   - Set `accept_native_code_risks = true` to accept the native-code risks that
     the template describes: setup writes `~/.local/bin/cdls` and a private
     client store (filesystem), listens on a `127.0.0.1` port (network), and
     runs `getent` (process).
   - Choose `tools`. The answers file is the whole selection. `tools = "all"`
     exposes every tool of every available Package. To expose less, use the
     `[tools]` table that the template lists, commented out, with every Package
     and tool: uncomment the Packages you want and trim their lists. Each run
     turns off every tool and Package that the file does not name, including
     tools that someone selected in the Gateway settings since the last run.

3. Apply it:

   ```sh
   ~/cloudless/headless/packages/external-gateway-setup --answers ~/gateway-answers.toml
   ```

   Setup first prints `workspace: <name> <id>`. Each step then prints one line,
   `unchanged:`, `changed:` or `stopped:`, followed by a summary. A successful
   first run ends with `check cdls reaches http://127.0.0.1:<port>`. A second run
   with the same file reports only `unchanged:` lines.

For another Workspace, copy the answers file, change `workspace`, and apply
it. The Package and `cdls` are already installed, so only that Workspace's
listener, connection and tools change.

Exit status 0 means done, 1 means stopped, and 2 means the answers file names
no single Workspace, an unavailable Package or an unknown tool, or the file or
the invocation is invalid. Setup checks all of this before its first change, so
exit 2 means nothing changed. When a line says `outcome unknown`, run the
inspect command that it prints, then run setup again. Setup never retries a
change.

Setup removes tools first and adds them after, so a stop part-way never exposes
more than the answers file allows. A Package that is unavailable when setup
runs, for example while its Provider restarts, keeps its saved selection, and
setup says so. Setup never disconnects, rotates, repairs, installs a skill, or
reloads the Package. Use the requests in
[headless onboarding](headless-onboarding.md) for those.

## Check the Gateway

These commands only read. They work in a fresh shell. Set `WS` to the Workspace
name as shown in the desktop app, or its ID:

```sh
source ~/.config/cloudless-headless/helpers.sh
WS="<Workspace name or ID>"
W=$(tm workspace list | python3 -I -c 'import json,sys; w=sys.argv[1]; m=[r["id"] for r in json.load(sys.stdin) if w in (r["id"], r["name"])]; print(m[0]) if len(m)==1 else sys.exit(f"{len(m)} Workspaces match {w!r}: {m}")' "$WS") && echo "W=$W"
GW=team.cloudless.external-gateway
echo '{}' | tm_req "$W" "$GW" external-gateway.setup.inspect
echo '{}' | tm_req "$W" "$GW" external-gateway.status.get
echo '{}' | tm_req "$W" "$GW" external-gateway.setup.status
~/.local/bin/cdls workspaces
~/.local/bin/cdls --workspace "$W" status
~/.local/bin/cdls --workspace "$W" call team.cloudless.conversations channel.list --major 1 --json '{}'
```

| Command | Expected result |
|---|---|
| `setup.inspect` | `cli.state` is `installed`; `connection.state` is `connected` and `authority` is `current` |
| `status.get` | `desiredEnabled` and `running` are `true`, with a `port`; `selectedTools` matches the answers file |
| `setup.status` | `phase` is `complete` |
| `cdls workspaces` | one line for each connected Workspace, each with its own port |
| `cdls status` | `reachable` is `true`, with the same Workspace ID |
| `channel.list` | the Workspace's visible Channels, including `#general` (needs `channel.list` selected) |

For each error code and its fix, see
[Common errors](headless-onboarding.md#common-errors). If a request reports
`outcomeUncertain: true`, inspect the state before you do anything else. Do not
repeat the request automatically.

## Hand over to external agents

Give each external agent the exact command `~/.local/bin/cdls`, the Workspace
ID, and the skill from `~/.local/bin/cdls --skill`. To install the skill into an
agent's skill folder, see
[Install the skill manually](headless-onboarding.md#install-the-skill-manually).
There is no folder chooser on Linux.

Tell agents to pass the Workspace ID, not the name, to `--workspace`. Record
IDs can repeat across Workspaces. For example, `#general` has the same ID in
every Workspace, so a call with the wrong `--workspace` succeeds in the wrong
Workspace without an error. Calls through the Gateway act as this
Installation's Workspace Person.

## Update the Package

If your Package is still in `~/.local/lib/cloudless-packages`, follow
[Move an install](#move-an-install-from-locallibcloudless-packages) instead.
The install command writes to `~/cloudless/headless/packages`, so a reload alone
would keep running the old copy.

Otherwise, run the install command again, then reload the Package. The script
replaces the Package Directory and the setup command in place:

```sh
curl -fsSL https://raw.githubusercontent.com/don-smith/cloudless-package-ci/main/install-package.sh | sh -s cloudless-external-gateway --headless
source ~/.config/cloudless-headless/helpers.sh
tm packages reload --package team.cloudless.external-gateway
```

Reload applies to every Workspace. Each Workspace keeps its listener port,
tool selection, and connection. Then run
`external-gateway-setup --answers` with each Workspace's answers file. It
updates `cdls` when needed.

### Move an install from `~/.local/lib/cloudless-packages`

Earlier versions of this guide installed into `~/.local/lib/cloudless-packages`.
Setup refuses a Package that is registered from a different directory, so move
the registration by hand. Removing a Package keeps its data, including each
Workspace's listener, connection and tool selection:

1. Install with the command above.
2. Remove the old registration:

   ```sh
   source ~/.config/cloudless-headless/helpers.sh
   tm packages remove --package team.cloudless.external-gateway
   ```

3. In each answers file, set `package_dir` to
   `~/cloudless/headless/packages/team.cloudless.external-gateway` and
   `accept_native_code_risks = true`.
4. Run setup with each answers file. The first run installs the Package from the
   new directory. Each run should end with a `summary:` line that reports
   `0 stopped`.
5. Remove `~/.local/lib/cloudless-packages/team.cloudless.external-gateway` and
   `~/.local/lib/cloudless-packages/external-gateway-setup`.

## Build from source

To build the Package yourself, use a native Linux x86_64 machine, which can be
the target. It needs rustup, Node.js and npm, git, a C toolchain, and binutils
(`strip`, which a test needs). From a clean checkout of this repository:

```sh
npm ci
npm run build:headless
```

The build validates the result and runs a smoke launch of the Backend. It
writes the Package Directory `dist/team.cloudless.external-gateway/` and the
setup command `dist/external-gateway-setup`. Copy each one by name into
`~/cloudless/headless/packages/` on the target, with `rsync -a --delete` for the
Package Directory or `cp -a` on the same machine. Do not copy all of `dist/`, do
not use a symbolic link, and create the folder under `umask 077`.

## Manual setup (reference)

To send the requests one at a time instead of running setup, install the
Package with `tm packages inspect --directory <dir>` and
`tm packages install --directory <dir> --package team.cloudless.external-gateway --input -`,
with `{"acceptedRisks":["filesystem","network","process"]}` on stdin. Then follow
[headless onboarding](headless-onboarding.md). It gives each Workspace request
with its exact JSON body; send each one with `tm_req`, as in
[Send requests through the Host](headless-onboarding.md#send-requests-through-the-host).
