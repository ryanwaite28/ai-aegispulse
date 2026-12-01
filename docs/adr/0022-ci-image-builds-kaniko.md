# ADR-0022 — CI image builds with kaniko (maintained fork); buildah tried and rejected

- **Status:** Accepted
- **Date:** 2026-12-01
- **Deciders:** Ryan M. Waite
- **PROJECT.md sections affected:** §4.3 (platform services), §6.3 (container builds), §9.2 (`build:images`), §10 (tooling decisions), §11 Phase 10, open decisions
- **Related FR/NFR:** NFR-15 (images, 95 MB layers), ADR-0007 (supply chain), ADR-0020 (branches)

## Revision (2026-12-01, same day): kaniko fork, not buildah
- **What happened:** the first decision below (buildah) failed on the real runner. In pipeline 81 all 15 `build:images` jobs stopped at `mounting an overlay … permission denied`.
- **Root cause:** the nodes run Ubuntu 26.04 with AppArmor, and containerd's default profile denies `mount` inside containers. buildah needs mounts even with `--isolation chroot`.
- **Why the pre-test missed it:** the k3d spike passed because Docker Desktop's VM has no AppArmor, so k3d cannot prove this class of behaviour.
- **Evidence for kaniko:** it never calls `mount`. It already builds and pushes on this runner (`demo/gitlab-runner-demo`, job 7, 2026-11-12).
- **Decision:** CI builds use **kaniko from the maintained fork `osscontainertools/kaniko`**.
  - Image: `ghcr.io/osscontainertools/kaniko:v1.29.1-debug`, pinned by digest `sha256:ebc38a98…`, 23 days old at adoption. Releases come about every two weeks; the upstream GoogleContainerTools project is archived.
  - `ci/build.sh` is POSIX `sh`, because the `-debug` image ships BusyBox and no bash.
  - Temp files live under `/kaniko`, because kaniko replaces the rest of the pod filesystem with the built image.
  - The 95 MB layer check reads the tarball kaniko writes before it pushes (`--tar-path`).
- **Verified on k3d** in an unprivileged 1 CPU / 2 GiB pod with the checkout on a volume (no push): console, gateway (largest layer 56 MB) and registry (Java/Gradle) all build. Memory peaked at the limit through page cache, with no OOM kill.
- **Lesson:** runtime-security behaviour (AppArmor, seccomp) has to be proven on the homelab runner itself; k3d is not evidence for it.

The original record follows.

## Context
- **The open decision.** PROJECT.md left "kaniko vs. buildah" for Phase 10 (ADR-0007): upstream kaniko (`gcr.io/kaniko-project/executor`) is archived and receives no fixes.
- **The runner.** The homelab GitLab Runner uses the Kubernetes executor in namespace `gitlab-runner` with `privileged = false`. Its limits are 1 CPU / 2 GiB per job, and jobs cannot override pod annotations or the security context. That rules out Docker-in-Docker, and it rules out rootless BuildKit, which needs seccomp and AppArmor relaxed.
- **The registry.** `registry.rmwhs.com` is GitLab's built-in registry, reached through Cloudflare. Every upload request is capped at 100 MB, so every pushed layer must stay under 95 MB (NFR-15).

## Decision
We build every application image in CI with **buildah**.
- **Image:** `quay.io/buildah/stable`, an `-immutable` tag pinned by digest (`v1.45.1-immutable`, `sha256:e5a33092…`).
- **Mode:** `--isolation chroot` and `--storage-driver vfs`, inside the unprivileged runner pod.
- **Script:** `ci/build.sh <image>` builds from `ci/images.tsv`, the same Dockerfiles and build arguments as compose. It then:
  1. writes the image to a local OCI layout and refuses any compressed layer ≥ 95 MB before uploading anything;
  2. pushes `$CI_REGISTRY_IMAGE/<image>:$CI_COMMIT_SHORT_SHA` with the job token;
  3. records the pushed digest in `ci-out/digests/<image>`, which deploy pins as `@sha256:` (§9.2 step 3).
- **No remote layer cache for now:** a cached build-stage layer (for example Gradle output) can exceed the 100 MB request cap.

## Options considered
| Option | Pros | Cons |
|---|---|---|
| buildah, chroot + vfs (chosen) | Maintained by Red Hat with versioned immutable tags. Works unprivileged under containerd (spike 2026-12-01 on k3d: multi-stage build, non-root result). Dockerfile-compatible. | vfs copies each layer, so it is slower and uses more disk. No in-cluster cache for now. |
| kaniko (archived upstream or a community fork) | Familiar; the cluster standard so far. | Upstream gets no security fixes; forks have uncertain maintenance and provenance. |
| BuildKit rootless | Fast, good caching. | Needs `seccomp=Unconfined` / AppArmor relaxed on the pod, which this runner cannot set per job. |
| Docker-in-Docker | Simple. | Needs privileged pods, which the platform forbids. |

## Consequences
- **Positive:**
  - No privileged builds.
  - The builder is maintained and pinned by digest.
  - The layer cap is enforced before upload, so a too-large layer fails with a clear message instead of an opaque Cloudflare 413.
  - Pushing uses the built-in `CI_JOB_TOKEN` registry credentials, so builds need no owner-provided secret.
- **Negative / accepted:**
  - vfs builds are slower and need node ephemeral storage. Each job builds one image within the 2 GiB limit; a Java/Gradle build that runs out of memory would show up as a failed job and be fixed per image.
  - Base images are still pulled from public registries until they are mirrored to `registry.rmwhs.com` (Phase 9 review follow-up, Phase 10).
- **Follow-up (Phase 10):**
  - registry-backed layer cache, limited to layers under the cap;
  - Trivy and Syft on the pushed digests;
  - cosign signing;
  - the CI tools image, built with the same path.

## Verification
- The `build:images` jobs succeed on `feature/project` for all 15 images.
- Each digest file resolves in the registry.
- A deliberately oversized layer fails `ci/build.sh` before the push (unit-tested through its layer check).

## Addendum (2026-12-01): content-keyed reuse (Phase 10c)
- **Why:** pipeline 94's three largest images failed to push. Every upload attempt got Cloudflare 524 (the origin did not answer within 100 s) while three large uploads shared the home uplink. Most commits change no image input, yet every pipeline re-uploaded all 15 images.
- **Plan step:** `plan:images` (`ci/lib/plan_images.py`) hashes each image's Dockerfile, its `ci/images.tsv` row and the git object ids of its inputs (`ci/image-inputs.tsv`, deliberately broad per Dockerfile family). It then asks the registry for tag `src-<key>`.
- **Build step:** found → `ci/build.sh` records the existing digest and exits. Missing → it builds and pushes both `<sha>` and `src-<key>`. A lookup error falls back to building.
- **Consequences:**
  - A reused image's embedded `GIT_SHA` is the commit that built it, not the current one.
  - Moving base-image tags are picked up by the scheduled `REBUILD_ALL=1` pipeline, not per commit.
  - `kaniko --push-retry` is raised to 6.

