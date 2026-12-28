// Posting an installer so that a failed upload can't take away a good one. GitHub has no resume and no swap, and
// `gh release upload --clobber` deletes the old file before it sends the new one, so a dropped connection leaves nothing.
// So the file goes up under a temporary name, GitHub's own fingerprint of it is checked, and only then does it get its real name.
// `api` is the small set of GitHub calls this needs: list(), remove(id), upload(name) -> true/false, rename(id, name).

export const temporaryName = (file) => `${file}.uploading`;
const isFinished = (asset) => asset.state === 'uploaded';
const matches = (asset, sha256, size) => isFinished(asset) && asset.digest === `sha256:${sha256}` && asset.size === size;

/** True when this version is offered and its installer is really there, so there's nothing to build or post. */
export function alreadyOffered(manifest, assets, version, file) {
  if (!manifest || manifest.version !== version || manifest.file !== file) return false;
  return assets.some((a) => a.name === file && matches(a, manifest.sha256, manifest.size));
}

/**
 * Puts the file up. On any failure the file under the real name is as it was, and this throws.
 * A finished file under the real name is replaced only after the new one is safely up, and never if it's the one being offered.
 */
export async function postInstaller({ file, sha256, size, offeredSha256 = null, attempts = 5, retryWaitMs = 30_000, api, log = () => {} }) {
  const temp = temporaryName(file);
  const named = async (name) => (await api.list()).find((a) => a.name === name);
  const before = await named(file);
  if (before && isFinished(before) && offeredSha256 && before.digest === `sha256:${offeredSha256}`) {
    throw new Error(`${file} is already posted and offered. Refusing to replace it.`);
  }

  let up = null;
  for (let attempt = 1; attempt <= attempts && !up; attempt++) {
    if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, retryWaitMs));
    log(`Uploading, attempt ${attempt} of ${attempts}`);
    try {
      for (const asset of await api.list()) {
        // Only ever an unfinished leftover, or our own temporary file. Never a finished installer.
        if (asset.name === temp || (asset.name === file && !isFinished(asset))) await api.remove(asset.id);
      }
      if (await api.upload(temp)) {
        const asset = await named(temp);
        if (asset && matches(asset, sha256, size)) up = asset;
        else log("GitHub's copy doesn't match the file here. Trying again.");
      }
    } catch (err) {
      log(`That attempt failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!up) {
    const left = await named(temp).catch(() => null);
    if (left) await api.remove(left.id).catch(() => {});
    throw new Error(`the upload failed ${attempts} times. Anything already posted wasn't touched.`);
  }

  const old = await named(file);
  if (old) await api.remove(old.id);
  await api.rename(up.id, file);
  const done = await named(file);
  if (!done || !matches(done, sha256, size)) throw new Error(`${file} doesn't match after naming it.`);
}

/** The real GitHub calls, through the gh command. `run(args)` returns { ok, out, err }; `copyAs(name)` returns the path of a copy with that name. */
export function githubApi({ repo, releaseId, tag, copyAs, run }) {
  const need = (result, what) => {
    if (!result.ok) throw new Error(`${what}: ${result.err || 'gh failed'}`);
    return result.out;
  };
  return {
    list: async () => JSON.parse(need(run(['api', `repos/${repo}/releases/${releaseId}/assets?per_page=100`]), 'Reading the release')),
    remove: async (id) => void need(run(['api', '-X', 'DELETE', `repos/${repo}/releases/assets/${id}`]), 'Removing a leftover'),
    rename: async (id, name) => void need(run(['api', '-X', 'PATCH', `repos/${repo}/releases/assets/${id}`, '-f', `name=${name}`]), 'Naming the file'),
    upload: async (name) => {
      const result = run(['release', 'upload', tag, copyAs(name), '--repo', repo]);
      if (!result.ok) throw new Error(result.err || 'gh release upload failed');
      return true;
    },
  };
}
