# Standalone quickstart: a first read-only PR review

One ordered path for a team outside Craft that starts from an empty database: from an upstream standalone image digest to a review of one pull request of your own repository, shown on your dashboard, tied to the PR head you chose, with nothing written to GitHub. Each step links to the guide with the details; this page does not repeat them.

The path uses the read-only evaluation ([Run a read-only evaluation](operations.md#run-a-read-only-evaluation)): one GitHub App with read permissions only, a sync limited to the tracked repository, and reviews that a person starts. Work through it once with a disposable repository that holds nothing of value (a fresh repository with one small pull request), then repeat it with the real one.

## Before you start

- A Kubernetes cluster your team owns, where you may create a namespace, a ServiceAccount, a Role, NetworkPolicies and an ingress with TLS for the dashboard's public origin (for example `https://autocraft.example.com`).
- One repository that is not a Craft repository, with an open pull request to review. Rust (Cargo) and pnpm repositories build; see [Repository toolchains](operations.md#repository-toolchains).
- The GitHub account or organization that owns that repository. It also owns the GitHub App.
- A machine for a Task Runner (Linux, macOS or WSL) with Claude Code or Codex signed in. The standalone image has no Claude CLI, so every model call runs on a Task Runner.
- `docker` with `buildx`, `jq` and `gh` (signed in as yourself) on your workstation, for the checks below.

The commands below use these placeholders: `ORG/REPO` the repository, `N` the pull request number, `SLUG` the App's slug, `autocraft` the namespace of AutoCraft's pod, `autocraft-builds` the namespace of its build and workspace pods.

## 1. Pick the image

Open the newest successful **Standalone publish** run in the Actions tab of `storytold/autocraft`. Its summary names the revision and two references with the same index digest: `docker.io/storytold/autocraft@sha256:…` and `ghcr.io/storytold/autocraft@sha256:…`. Always pin that digest, never the moving `standalone` tag. Check it before you deploy:

```sh
IMAGE=ghcr.io/storytold/autocraft@sha256:DIGEST
docker buildx imagetools inspect "$IMAGE" --format '{{json .Manifest}}' \
  | jq -r '.manifests[] | select(.platform.os == "linux") | "\(.platform.architecture) \(.digest)"'
# exactly two lines: amd64 and arm64
docker buildx imagetools inspect ghcr.io/storytold/autocraft@PLATFORM_DIGEST --format '{{json .Image}}' \
  | jq '.config.Labels'
# for each of the two: org.opencontainers.image.revision is the run's revision, io.storytold.autocraft.profile is standalone
```

What the image holds and leaves out: [Image](deploy-checklist.md#image) and [Running in a container](operations.md#running-in-a-container). When no successful run exists yet, there is no upstream digest: build one from the checkout with `deploy/container/build-push.sh --standalone` into your own registry, as [Image](deploy-checklist.md#image) describes.

## 2. Register one GitHub App

Register the App by hand under the account that owns the repository, as in [Set up sign-in with a GitHub App](operations.md#set-up-sign-in-with-a-github-app) with the permissions of [Run a read-only evaluation](operations.md#run-a-read-only-evaluation):

- Callback URL: `<AUTOCRAFT_BASE_URL>/auth/callback`.
- Repository permissions, all **Read-only**: Metadata, Contents, Pull requests, Issues, Actions, Checks. No write permission, so GitHub itself refuses a write as well.
- Webhook: leave it inactive for the evaluation; the periodic process polls.
- Install it on the one repository only. Generate a private key.

Write `secrets.json` (mode 0600, every value a string, no `github_client_id` or `github_client_secret`):

```json
{ "session_key": "<at least 32 random characters>", "github_app_id": "123456", "github_app_slug": "SLUG",
  "github_app_private_key": "-----BEGIN RSA PRIVATE KEY-----\n…", "github_app_client_id": "…", "github_app_client_secret": "…" }
```

The dashboard's own registration form needs a signed-in operator, which a new install does not have yet; that is why this App is registered by hand.

## 3. Deploy on your cluster

Copy `deploy/k8s/autocraft.yaml` and edit your copy:

- Put the digest of step 1 into the three `image:` fields and into `AUTOCRAFT_IMAGE` of the runner, and your origin into both `AUTOCRAFT_BASE_URL` values.
- Add the read-only and tracked-only settings to the `env` of all three containers (`dashboard`, `runner`, `periodic`). A process started without the first one still writes.

  ```yaml
  - { name: AUTOCRAFT_GITHUB_READ_ONLY, value: "1" }
  - { name: AUTOCRAFT_SYNC_TRACKED_ONLY, value: "1" }
  ```

- Give the runner the cluster access of [Build pods](operations.md#build-pods) ("What the cluster must provide"): a ServiceAccount bound to the Role in `autocraft-builds`, plus `get` and `create` on `pods/exec` there, since the workspace tools run through exec. The manifest sets `automountServiceAccountToken: false`, so set `serviceAccountName` on the pod and mount the account's token and `ca.crt` into the runner container only, at `/var/run/secrets/kubernetes.io/serviceaccount`. Add the NetworkPolicies of the same table.

Then follow the first start of [Kubernetes](operations.md#kubernetes): apply with `replicas: 0`, place `secrets.json` on the `config-autocraft-0` claim (uid 10001, mode 0600) from a helper pod, delete the helper, and scale to 1. Under the App identity the `autocraft-github` Secret is not needed; the manifest refers to it as optional. Put the dashboard Service (3005) behind your TLS ingress and never publish 8981 ([Outside access](deploy-checklist.md#outside-access)).

The `dashboard` container does not come up yet: a secrets file without the OAuth App pair needs the GitHub App identity, which step 4 selects, so until then the dashboard exits at each start (`kubectl logs -n autocraft autocraft-0 -c dashboard` names `autocraft-server identity app`) and Kubernetes restarts it with a growing back-off. The `runner` container keeps running, so go on with step 4 in it.

## 4. First operator and a scoped first sync

Run the CLI in the runner container; the image's entrypoint passes any command to it. Select the App identity first, before anything else:

```sh
ac() { kubectl exec -n autocraft autocraft-0 -c runner -- /app/deploy/entrypoint.sh "$@"; }
ac identity app                # the dashboard starts at its next restart after this
ac access add YOUR_GITHUB_LOGIN --operator
ac repos home-owner ORG
ac repos track ORG/REPO
ac repos list                  # switches on: enabled,train; Review, Fix, Merge and Fix red main stay off
ac core on
ac pipeline on
ac sync --repo ORG/REPO        # the first sync, of this repository only
ac sync-status
```

Leave Review, Fix, Merge and Fix red main off, so nothing runs that nobody started; the merge train runs as a dry run in this mode. Tracking and sync: [Tracked repos](operations.md#tracked-repos).

Once `identity app` has run, the `dashboard` container starts at its next restart (the back-off can take up to five minutes) and stays up: `kubectl get pod -n autocraft autocraft-0` shows all three containers ready, and `https://autocraft.example.com/healthz` answers `ok`.

## 5. Workspace environment

Reviews run read-only in a workspace pod at the PR head. Add one Kubernetes environment whose workspace pods use the cluster's default priority. With `--workspace-priority cluster-default`, the workspace pods and the pods their sessions start name no priority class, so `craft-workspace-v2` and `craft-session-build` need not exist:

```sh
ac envs add pods --label "Cluster pods" --kind kubernetes --slots 2 --workspace-slots 2 \
  --namespace autocraft-builds --worker-url http://autocraft-worker-api.autocraft.svc:8981 \
  --workspace-priority cluster-default --toolchain-image node-24=REGISTRY/node-24@sha256:DIGEST
ac envs toolchains ORG/REPO    # the toolchain the repository builds in, and whether the environment has its image
ac envs list                   # pods: online
```

Name the toolchain your repository needs (`rust-stable` or `node-<major>`) with an image pinned by digest ([Toolchain images](operations.md#toolchain-images)). Every other option, such as `--storage-class` when the cluster has no `local-path` class, is in the settings table of [Build pods](operations.md#build-pods).

That setting does not cover the environment's build pods. They still name AutoCraft's build classes (`craft-build`, `craft-merge` and `craft-build-continue`, value 1000 or more), and a cluster without these PriorityClasses refuses them. Either define the three classes in the cluster as never preempting, or give every build pod one class the cluster already has with `ac envs set pods --priority-class NAME`. How build pod and workspace pod priorities relate is under `--priority-class` and `--workspace-priority` in that table.

The Environments page (`/envs`) shows the environment online.

## 6. Task Runner

Sign in at your origin as the operator, open Connect, and follow [Setting up a Task Runner](operations.md#setting-up-a-task-runner) on your machine: download the Task Runner from your origin and run `autocraft setup https://autocraft.example.com`, approve the code on the Connect page, choose the harness login, then `autocraft doctor` and `autocraft work`. The Connect page lists the same steps with your origin filled in.

## 7. Review a pull request on the dashboard

Open the pull request's item page (`/items/ORG/REPO/N`, or Items). Note the head in its header (`head abc1234`) and compare it with the pull request's newest commit on GitHub; while they differ, wait for the next poll. Type `review` in its chat. The page sends the head it shows with the request, and that head is the one the start accepts. The review's own head (`tasks.head_at_start`) is the head the mirror holds when the review is queued. If the mirror is already past the accepted head by then, AutoCraft runs a delta review from the accepted head, and `head_at_start` is the newer commit. Waiting until the page's head matches GitHub's narrows that window but does not close it; step 8 checks which head the review read. Do not push to the pull request until the review ends: a review whose branch moves goes on with the new commits.

The review's model call runs on your Task Runner and its tools in a workspace pod. Its result shows on the item page. The review comment it would post fails once and is not sent: the item's history has a line saying that GitHub writes are off.

## 8. Check the head and that nothing was written

The review's head, against the head GitHub has:

```sh
sql() { kubectl exec -n autocraft autocraft-0 -c runner -- sqlite3 -readonly /data/mirror.db "$1"; }
KEY=$(sql "SELECT t.name FROM tracked_repos t JOIN repos r ON r.name = t.name
  WHERE lower(r.owner) = lower('ORG') AND lower(coalesce(r.gh_name, r.name)) = lower('REPO')")
printf '%s\n' "$KEY"
# one line: the key AutoCraft stores for ORG/REPO, REPO (or ORG+REPO when another owner's REPO is also known)
[ -n "$KEY" ] && [ "$(printf '%s\n' "$KEY" | wc -l)" -eq 1 ] || echo "STOP: ORG/REPO has no unique tracked key"
sql "SELECT id, kind, scope, state, outcome, head_at_start FROM tasks WHERE repo = '$KEY' AND number = N AND kind = 'review' ORDER BY id"
REVIEWED=$(sql "SELECT head_at_start FROM tasks WHERE repo = '$KEY' AND number = N AND kind = 'review' ORDER BY id DESC LIMIT 1")
gh pr view N --repo ORG/REPO --json headRefOid --jq .headRefOid
```

When the check prints `STOP`, every query that uses `$KEY` reads the wrong rows or none: stop here and look at `ac repos list`. `$REVIEWED`, the `head_at_start` of the review, is the commit the review read. It should be the commit `gh` prints and the head the item page showed in step 7. When it differs from the one `gh` prints, the pull request moved after the review was queued, or the mirror was past the head the page showed when you typed `review` (a delta review from the page's head): the review read `$REVIEWED`, not GitHub's head, so repeat the evaluation on a pull request that nobody pushes to.

No GitHub write, on the instance and on GitHub:

```sh
sql "SELECT kind, state, error FROM effects WHERE repo = '$KEY' AND number = N ORDER BY id"
# every effect that writes to GitHub: failed, "GitHub writes are off: …"
sql "SELECT action, count(*) FROM audit GROUP BY action ORDER BY action"
# no GitHub write action (src/github/actions.ts at the image's revision, and *-push);
# only github-app-manager, app-install-removed and webhook-redeliver may appear among them
gh api --paginate repos/ORG/REPO/issues/N/timeline \
  --jq '.[] | select((.actor.login // .user.login // "") == "SLUG[bot]") | .event'
gh api --paginate "repos/ORG/REPO/commits/$REVIEWED/check-runs?per_page=100" \
  --jq '.check_runs[] | select(.app.slug == "SLUG") | .name'
# both print nothing
```

A refused write leaves no audit row, so the audit log holds no write of the evaluation ([Run a read-only evaluation](operations.md#run-a-read-only-evaluation)). The Audit log page (`/audit`) shows the same rows.

## 9. The next digest

For an upgrade, take the digest of the newest successful **Standalone publish** run, as in step 1, and run the same checks. The workflow moves the `standalone` tag only after it verified both registries, so this prints the same digest:

```sh
docker buildx imagetools inspect docker.io/storytold/autocraft:standalone --format '{{printf "%s" .Manifest.Digest}}'
```

`https://github.com/storytold/autocraft/compare/OLD_REVISION...NEW_REVISION` lists what changed. Take a snapshot first (`ac backup pre-upgrade 3`), put the new digest into the three `image:` fields and `AUTOCRAFT_IMAGE`, and apply; the single replica is replaced.

## Limits

- The standalone image has no Claude CLI and no `jev`. With the pipeline on, the classify, priority and duplicate steps also run over the synced items, done by Haiku on Task Runners; `ac pipeline limit <step> --per-day N` caps them.
- `deploy/k8s/autocraft.yaml` holds no ServiceAccount, Role or NetworkPolicy for build and workspace pods; your cluster configuration adds them (step 3).
- The manifest runs SQLite on one replica ([Processes](deploy-checklist.md#processes)).
- The read-only mode is set per process. To leave it, follow the end of [Run a read-only evaluation](operations.md#run-a-read-only-evaluation).
- This page was rehearsed only with a disposable local database: the commands of steps 4 and 5 and the queries of step 8 ran there. The image checks, the App, the cluster, the sync from GitHub, the Task Runner and the review were not run end to end.
