const crypto = require("node:crypto");

const MediaManager = require("../../data-managers/media-manager");
const MediaService = require("./media-service");
const TenantManager = require("../../data-managers/tenant-manager");
const storage = require("../storage");
const { MEDIA_KIND, STORAGE_PROVIDER } = require("../../schemas/mediaSchema");
const { MigrationReport } = require("./migration-report");
const { NextcloudManager } = require("../../data-managers/file-manager");
const { StorageNotFoundError } = require("../../../errors/StorageError");
const {
  PRESET_NAMES,
  VARIANT_FORMAT,
  VARIANT_MIME_TYPE,
} = require("./image-variants");
const { variantKey } = require("../storage/media-keys");
const { BOOKING_DOCUMENT } = require("./booking-documents");
const { LEGACY_ROOTS } = require("./legacy-path");
const {
  DECODABLE_IMAGE_MIME_TYPES,
  detectStoredType,
} = require("./media-file-type");
const { listLegacyTree } = require("./media-import");
const { MediaUsageService } = require("./media-usage");
const { DOMAIN } = require("../authorization/reach");
const { decryptUpload } = require("../customer-upload/customer-upload-crypto");
const {
  withMigrationLock,
} = require("../../../../migrations/lib/migration-lock");

/** The lease lock a real relocation holds, beside the migration runner's. */
const RELOCATE_LOCK_KEY = "media-relocate";

/**
 * How a scope reads in a report — `null` is the instance, not a nameless tenant.
 *
 * @param {string|null} tenantId - The tenant of a medium.
 * @returns {string}
 */
function scopeLabel(tenantId) {
  return tenantId ?? "instance";
}

/**
 * Every key a medium claims: the original plus each variant it actually lists.
 *
 * @param {Object} media - The medium.
 * @returns {string[]}
 */
function claimedKeys(media) {
  return [
    media.storage?.key,
    ...(media.variants || []).map((variant) => variant.key),
  ].filter(Boolean);
}

/**
 * Whether a key exists at the provider of a medium.
 *
 * @param {Object} media - The medium the key belongs to.
 * @param {string} key - The key to probe.
 * @returns {Promise<boolean>}
 */
async function keyExists(media, key) {
  try {
    await MediaService.providerFor(media).stat({ key });
    return true;
  } catch (error) {
    if (error instanceof StorageNotFoundError) {
      return false;
    }

    throw error;
  }
}

/**
 * Regenerates the variants of the image stock — how existing media catch up
 * with a changed preset set, and how imported media get their variants at all
 * (§4.10). Each medium is regenerated at its own provider.
 *
 * @param {Object} [params]
 * @param {boolean} [params.dryRun] - Whether to only rehearse.
 * @param {string} [params.tenantId] - Restrict to one tenant.
 * @returns {Promise<MigrationReport>}
 */
async function regenerate({ dryRun = false, tenantId } = {}) {
  const report = new MigrationReport("regenerate", dryRun);

  const filter = { kind: MEDIA_KIND.IMAGE };
  if (tenantId !== undefined) {
    filter.tenantId = tenantId ?? null;
  }

  const media = await MediaManager.getAllMedia(filter, DOMAIN);

  for (const medium of media) {
    try {
      if (dryRun) {
        report.processedOne();
        continue;
      }

      const result = await MediaService.regenerateVariants(medium);

      // Same bytes as before means the stock was already current — a second run
      // of the command touches neither storage nor database.
      if (result.added.length === 0 && result.removed.length === 0) {
        report.skippedOne();
        continue;
      }

      report.processedOne();
    } catch (error) {
      report.failed(`media:${medium.id}`, error);
    }
  }

  return report;
}

/**
 * Gives the image stock from before 4.3 the original dimensions a fresh upload
 * stores at once. Each medium is read once at its own provider and gets its two
 * numbers written, nothing else — no byte, key or variant changes hands. Only
 * images sharp can read are asked for: a document or an ICO has no dimensions
 * and stays null. A medium that already carries its dimensions is skipped, so
 * a second run reads nothing and reports the whole stock as skipped, the way
 * `regenerate` does.
 *
 * @param {Object} [params]
 * @param {boolean} [params.dryRun] - Whether to only rehearse.
 * @param {string} [params.tenantId] - Restrict to one tenant.
 * @returns {Promise<MigrationReport>}
 */
async function backfillDimensions({ dryRun = false, tenantId } = {}) {
  const report = new MigrationReport("backfill-dimensions", dryRun);

  report.note(
    "documents and ICO images carry no dimensions and are not looked at",
  );

  const filter = {
    kind: MEDIA_KIND.IMAGE,
    mimeType: { $in: DECODABLE_IMAGE_MIME_TYPES },
  };
  if (tenantId !== undefined) {
    filter.tenantId = tenantId ?? null;
  }

  const media = await MediaManager.getAllMedia(filter, DOMAIN);

  for (const medium of media) {
    try {
      if (medium.width != null && medium.height != null) {
        report.skippedOne();
        continue;
      }

      if (dryRun) {
        report.processedOne();
        continue;
      }

      const data = await MediaService.getBuffer(medium);
      const detected = await detectStoredType(data, medium.originalFileName);

      if (!detected.image) {
        throw new Error(
          `bytes do not decode as ${medium.mimeType}, no dimensions read`,
        );
      }

      await MediaManager.setDimensions(medium.id, medium.tenantId, {
        width: detected.image.width,
        height: detected.image.height,
      });

      report.processedOne();
    } catch (error) {
      report.failed(`media:${medium.id}`, error);
    }
  }

  return report;
}

/**
 * Holds the database against the storage: every key a medium claims has to be
 * there. The reverse direction cannot be checked — the provider contract has no
 * `list` on purpose — so bytes without a medium surface in `cleanup` instead,
 * and only where a medium's own key space can be probed.
 *
 * @param {Object} [params]
 * @param {boolean} [params.dryRun] - Accepted for symmetry; `verify` never writes.
 * @returns {Promise<MigrationReport>}
 */
async function verify({ dryRun = false } = {}) {
  const report = new MigrationReport("verify", dryRun);
  const media = await MediaManager.getAllMedia({}, DOMAIN);

  for (const medium of media) {
    try {
      const missing = [];

      for (const key of claimedKeys(medium)) {
        if (!(await keyExists(medium, key))) {
          missing.push(key);
        }
      }

      if (missing.length > 0) {
        report.orphan(
          `media:${medium.id}`,
          `missing bytes: ${missing.join(", ")}`,
        );
        continue;
      }

      report.processedOne();
    } catch (error) {
      report.failed(`media:${medium.id}`, error);
    }
  }

  return report;
}

/**
 * Removes bytes that lie in the key space of a medium without belonging to it —
 * a variant of a preset that has since been dropped, or one a regeneration
 * could not clear away. Only keys a medium could ever have written are probed;
 * without a `list` operation there is nothing else to go by, so bytes of an
 * already deleted medium stay out of reach and are the operator's to remove.
 *
 * @param {Object} [params]
 * @param {boolean} [params.dryRun] - Whether to only rehearse.
 * @returns {Promise<MigrationReport>}
 */
async function cleanup({ dryRun = false } = {}) {
  const report = new MigrationReport("cleanup", dryRun);

  report.note(
    "only the key space of existing media is reachable — bytes of an already " +
      "deleted medium have to be removed by hand",
  );

  const media = await MediaManager.getAllMedia(
    { kind: MEDIA_KIND.IMAGE },
    DOMAIN,
  );

  for (const medium of media) {
    try {
      const claimed = new Set(claimedKeys(medium));

      const candidates = PRESET_NAMES.map((name) =>
        variantKey({
          tenantId: medium.tenantId ?? null,
          mediaId: medium.id,
          name,
          format: VARIANT_FORMAT,
        }),
      ).filter((key) => !claimed.has(key));

      const stale = [];

      for (const key of candidates) {
        if (await keyExists(medium, key)) {
          stale.push(key);
        }
      }

      if (stale.length === 0) {
        report.skippedOne();
        continue;
      }

      if (!dryRun) {
        await MediaService.providerFor(medium).deleteMany({ keys: stale });
      }

      stale.forEach(() => report.processedOne());
    } catch (error) {
      report.failed(`media:${medium.id}`, error);
    }
  }

  return report;
}

/**
 * How many media a scope holds, keyed by tenant.
 *
 * @param {Object[]} media - The media to count.
 * @returns {Map<string|null, number>}
 */
function countByScope(media) {
  const counts = new Map();

  for (const medium of media) {
    const key = medium.tenantId ?? null;
    counts.set(key, (counts.get(key) || 0) + 1);
  }

  return counts;
}

/**
 * The legacy paths that more than one medium claims. One legacy file is one
 * medium per tenant (§4.10) — a group larger than one is stock from before that
 * rule, and its size is what tells an operator which kind of run they are
 * cleaning up after.
 *
 * @param {Object[]} media - Imported media.
 * @returns {{groups: number, media: number, largest: number}}
 */
function duplicateLegacyPaths(media) {
  const sizes = new Map();

  for (const medium of media) {
    // The pair is the identity, so the separator must not occur in a path.
    const key = `${scopeLabel(medium.tenantId)}\u0000${medium.legacyPath}`;
    sizes.set(key, (sizes.get(key) || 0) + 1);
  }

  const duplicates = [...sizes.values()].filter((size) => size > 1);

  return {
    groups: duplicates.length,
    media: duplicates.reduce((sum, size) => sum + size, 0),
    largest: duplicates.reduce((largest, size) => Math.max(largest, size), 0),
  };
}

/**
 * Writes what a scope holds after a purge into the report — the check an
 * operator runs the command for: no imported media left, and how much library
 * is still there.
 *
 * @param {MigrationReport} report - The report to write into.
 * @param {Object} params
 * @param {boolean} params.dryRun - Whether the run was a rehearsal.
 * @param {Object[]} params.media - The media the run looked at.
 * @param {string} [params.tenantId] - The tenant the run was restricted to.
 * @returns {Promise<void>}
 */
async function noteRemaining(report, { dryRun, media, tenantId }) {
  if (dryRun) {
    report.note("dry run — nothing was deleted, the scope is unchanged");
    return;
  }

  // An explicitly named tenant is reported even when it held nothing, because
  // that is the answer the operator asked for.
  const scopes = new Set(media.map((medium) => medium.tenantId ?? null));
  if (tenantId !== undefined) {
    scopes.add(tenantId ?? null);
  }

  const parts = [];

  for (const scopeTenantId of scopes) {
    const [imported, total] = await Promise.all([
      MediaManager.countMedia({
        tenantId: scopeTenantId,
        legacyPath: { $ne: null },
      }),
      MediaManager.countMedia({ tenantId: scopeTenantId }),
    ]);

    parts.push(
      `${scopeLabel(scopeTenantId)}: ${imported} imported of ${total} media`,
    );
  }

  report.note(`remaining — ${parts.join(", ") || "nothing was in scope"}`);
}

/**
 * Removes every imported medium of a scope, so a broken or superseded import
 * can simply be run again. The legacy tree is the source it comes back from and
 * stays untouched — this command is the counterpart of `purge-legacy`, not a
 * step towards it.
 *
 * Deliberately generic over `legacyPath`: an operator cleans up after an import
 * run, not after one known tenant, and `--tenant` narrows it where that matters.
 *
 * @param {Object} [params]
 * @param {boolean} [params.dryRun] - Whether to only rehearse.
 * @param {string} [params.tenantId] - Restrict to one tenant.
 * @returns {Promise<MigrationReport>}
 */
async function purgeImported({ dryRun = false, tenantId } = {}) {
  const report = new MigrationReport("purge-imported", dryRun);

  report.note(
    "the legacy tree stays untouched — the import is the source of truth and " +
      "is meant to run again afterwards",
  );
  report.note(
    "the indexes of a pre-reference-model stock (`bookingId_1`, " +
      "`legacyPath_1`) are not dropped here — remove them by hand once the " +
      "scope is clean",
  );

  const scope = { legacyPath: { $ne: null } };
  if (tenantId !== undefined) {
    scope.tenantId = tenantId ?? null;
  }

  const media = await MediaManager.getAllMedia(scope, DOMAIN);
  const found = [...countByScope(media)]
    .map(([scopeTenantId, count]) => `${scopeLabel(scopeTenantId)}: ${count}`)
    .join(", ");

  report.note(
    `found ${media.length} imported media${found ? ` — ${found}` : ""}`,
  );

  const duplicates = duplicateLegacyPaths(media);
  report.note(
    duplicates.groups === 0
      ? "duplicate legacy paths: none"
      : `duplicate legacy paths: ${duplicates.groups} group` +
          `${duplicates.groups === 1 ? "" : "s"}, ${duplicates.media} media, ` +
          `largest ${duplicates.largest}`,
  );

  // Deleting through the service skips the in-use check the API route makes
  // (§4.7), so it is made here — once, for the whole scope. A single finding
  // stops the run: half a purge would leave references pointing at nothing,
  // and which of them is safe to drop is not this command's call.
  for (const medium of media) {
    try {
      const usage = await MediaUsageService.findUsage({
        tenantId: medium.tenantId,
        mediaId: medium.id,
      });

      if (usage.length > 0) {
        const sites = usage.map((site) => `${site.type}:${site.id}`).join(", ");
        report.failed(`media:${medium.id}`, `still referenced by ${sites}`);
      }
    } catch (error) {
      report.failed(`media:${medium.id}`, error);
    }
  }

  if (report.errors.length > 0) {
    report.note(
      "nothing was deleted — resolve the references above, then run the " +
        "command again",
    );
    return report;
  }

  for (const medium of media) {
    try {
      if (dryRun) {
        report.processedOne();
        continue;
      }

      const removed = await MediaService.deleteMedia(medium);

      // Bytes go best-effort, and once the document is gone `cleanup` can no
      // longer reach that key space — so whatever survives is named here.
      for (const key of claimedKeys(medium)) {
        if (await keyExists(medium, key)) {
          report.orphan(`media:${medium.id}`, `bytes left in storage: ${key}`);
        }
      }

      if (!removed) {
        // Someone got there first; the target state holds either way.
        report.skippedOne();
        continue;
      }

      report.processedOne();
    } catch (error) {
      report.failed(`media:${medium.id}`, error);
    }
  }

  await noteRemaining(report, { dryRun, media, tenantId });

  return report;
}

/**
 * Every file of a medium as the relocation sees it: its unchanged key, the
 * size and checksum the database claims, and the content type to store it
 * under at the target. An encrypted original (a customer upload) is stored
 * as an opaque blob; size and checksum are those of its plain bytes.
 *
 * @param {Object} media - The medium.
 * @returns {{key: string, size: number|null, checksum: string, contentType: string, encrypted: boolean}[]}
 */
function fileEntries(media) {
  const encrypted = Boolean(media.encryption);
  return [
    {
      key: media.storage?.key,
      size: media.size ?? null,
      checksum: media.checksum || "",
      contentType: encrypted ? "application/octet-stream" : media.mimeType,
      encrypted,
    },
    ...(media.variants || []).map((variant) => ({
      key: variant.key,
      size: variant.size ?? null,
      checksum: variant.checksum || "",
      contentType: VARIANT_MIME_TYPE,
    })),
  ].filter((file) => Boolean(file.key));
}

/**
 * Copies one file of a medium to the target provider and verifies the copy
 * before anyone relies on it: size always (`stat` at the target against what
 * the database claims), checksum where the database has one, computed from
 * the very bytes that were copied. Last, the copy is read back from the target
 * and compared byte for byte, because the source copy goes once the medium
 * has moved.
 *
 * An encrypted file travels as the blob it is; it is decrypted only to check
 * it against the size and checksum of its plain bytes, so a blob that does
 * not decrypt with this instance's key never flips.
 *
 * The provider contract takes buffers, not streams, so the file passes through
 * memory; media are capped by the upload limits, which keeps that safe.
 *
 * @param {Object} params
 * @param {import("../storage/storage-provider").StorageProvider} params.source
 * @param {import("../storage/storage-provider").StorageProvider} params.target
 * @param {{key: string, size: number|null, checksum: string, contentType: string, encrypted?: boolean}} params.file
 * @returns {Promise<void>}
 * @throws {Error} When the source misses the file or the copy does not verify.
 */
async function copyAndVerify({ source, target, file }) {
  let data;

  try {
    data = await source.getBuffer({ key: file.key });
  } catch (error) {
    if (error instanceof StorageNotFoundError) {
      throw new Error(`missing source bytes: ${file.key}`);
    }
    throw error;
  }

  let plain = data;
  if (file.encrypted) {
    try {
      plain = decryptUpload(data);
    } catch (error) {
      throw new Error(`cannot decrypt ${file.key}: ${error.message}`);
    }
    if (file.size !== null && plain.length !== file.size) {
      throw new Error(
        `size mismatch of the plain bytes of ${file.key}: ` +
          `expected ${file.size}, found ${plain.length}`,
      );
    }
  }
  const checksum = crypto.createHash("sha256").update(plain).digest("hex");

  await target.put({
    key: file.key,
    data,
    contentType: file.contentType,
  });

  const stat = await target.stat({ key: file.key });
  const expectedSize = file.encrypted ? data.length : file.size ?? data.length;

  if (stat.size !== expectedSize) {
    throw new Error(
      `size mismatch at ${target.name} for ${file.key}: ` +
        `expected ${expectedSize}, found ${stat.size}`,
    );
  }

  if (file.checksum && file.checksum !== checksum) {
    throw new Error(`checksum mismatch for ${file.key}`);
  }

  // The source copy is removed once the medium has moved, so the target must
  // hand back exactly the bytes that were put — not merely as many.
  const copied = await target.getBuffer({ key: file.key });

  if (!copied.equals(data)) {
    throw new Error(`copy at ${target.name} does not read back: ${file.key}`);
  }
}

/**
 * Moves the stock to one storage provider (§4.2 of the media spec): every
 * medium whose storage location is not the target yet travels as a whole —
 * original plus all variants, under unchanged keys — or not at all. Only after
 * every file is copied and verified does the medium's `storage.provider` flip;
 * from that moment every delivery path reads from the target. Only then are
 * the medium's files removed at the old provider, each one named in the
 * report — otherwise a sensitive proof would outlive its deletion deadline
 * there. A file that cannot be removed is an error of the run, with its key.
 * Each file goes only while the medium, read afresh, still reads from the
 * target: a run that overlaps in the opposite direction may have made the old
 * copy the live one again.
 *
 * Safe to run during operation and safe to abort: before the flip nothing has
 * happened but harmless copies at the target, after the flip the medium has
 * fully moved. A second run skips everything that already lives at the target
 * and simply overwrites the half-finished copies of media that failed. An
 * abort between the flip and the removal leaves that medium's old copy behind,
 * unnamed — a second run no longer sees it.
 *
 * @param {Object} params
 * @param {string} params.to - Target provider, `nextcloud` or `s3`.
 * @param {boolean} [params.dryRun] - Whether to only rehearse.
 * @param {string} [params.tenantId] - Restrict to one tenant.
 * @returns {Promise<MigrationReport>}
 */
async function relocate({ dryRun = false, tenantId, to } = {}) {
  if (!Object.values(STORAGE_PROVIDER).includes(to)) {
    throw new Error(
      `Unknown target provider "${to}". Expected one of: ` +
        Object.values(STORAGE_PROVIDER).join(", "),
    );
  }

  const report = new MigrationReport("relocate", dryRun);

  const filter = { "storage.provider": { $ne: to } };
  if (tenantId !== undefined) {
    filter.tenantId = tenantId ?? null;
  }

  const media = await MediaManager.getAllMedia(filter, DOMAIN);

  // What would move, per scope — media and files, the numbers an operator
  // sizes the run with.
  const scopes = new Map();

  for (const medium of media) {
    const key = medium.tenantId ?? null;
    const entry = scopes.get(key) || { media: 0, files: 0 };
    entry.media += 1;
    entry.files += fileEntries(medium).length;
    scopes.set(key, entry);
  }

  const fileCount = [...scopes.values()].reduce(
    (sum, entry) => sum + entry.files,
    0,
  );
  const found = [...scopes]
    .map(
      ([scopeTenantId, entry]) =>
        `${scopeLabel(scopeTenantId)}: ${entry.media} media ` +
        `(${entry.files} files)`,
    )
    .join(", ");

  report.note(
    `found ${media.length} media (${fileCount} files) not at ${to}` +
      `${found ? ` — ${found}` : ""}`,
  );

  const target = storage.getStorageProvider(to);

  for (const medium of media) {
    try {
      if (dryRun) {
        // What a real run would trip over: files the database claims but the
        // source provider does not hold — the same view `verify` takes.
        const missing = [];

        for (const file of fileEntries(medium)) {
          if (!(await keyExists(medium, file.key))) {
            missing.push(file.key);
          }
        }

        if (missing.length > 0) {
          report.failed(
            `media:${medium.id}`,
            `missing source bytes: ${missing.join(", ")}`,
          );
          continue;
        }

        const source = MediaService.providerFor(medium);

        if (source.name !== target.name) {
          for (const file of fileEntries(medium)) {
            report.note(
              `would remove ${source.name}:${file.key} (media:${medium.id})`,
            );
          }
        }

        report.processedOne();
        continue;
      }

      const source = MediaService.providerFor(medium);

      for (const file of fileEntries(medium)) {
        await copyAndVerify({ source, target, file });
      }

      // The flip — atomic per medium, only after every file made it, and
      // targeted at the one field, so a run during operation never overwrites
      // concurrent edits with the stale document it fetched at the start.
      await MediaManager.setStorageProvider(medium.id, medium.tenantId, to);

      report.processedOne();

      // Only now, with every file verified at the target and the medium
      // reading from there, does the old copy go — file by file, each named
      // in the report, so no proof outlives its deletion deadline at the old
      // provider. A medium without a recorded provider resolves to the
      // configured one, which may be the target itself: its only copy stays.
      if (source.name === target.name) {
        report.note(
          `media:${medium.id} already lived at ${target.name}, nothing removed`,
        );
        continue;
      }

      for (const file of fileEntries(medium)) {
        try {
          // Another run may have moved the medium on since the flip, back to
          // the source even: its files there are the live copy again. The old
          // copy goes only while the medium reads from the target, or once it
          // is gone altogether.
          const current = await MediaManager.getMedia(
            medium.id,
            medium.tenantId,
            DOMAIN,
          );
          const readsFrom = current && MediaService.providerFor(current).name;

          if (current && readsFrom !== target.name) {
            report.note(
              `${source.name}:${file.key} left in place, ` +
                `media:${medium.id} reads from ${readsFrom} again`,
            );
            continue;
          }

          await source.delete({ key: file.key });
          report.note(
            `removed ${source.name}:${file.key} (media:${medium.id})`,
          );
        } catch (error) {
          report.failed(
            `${source.name}:${file.key}`,
            `old copy of media:${medium.id} left behind, remove it by hand: ` +
              (error?.message || String(error)),
          );
        }
      }
    } catch (error) {
      report.failed(`media:${medium.id}`, error);
    }
  }

  return report;
}

/**
 * Runs {@link relocate} alone: a real run holds the lease lock
 * `media-relocate` from the first copy through the last deletion, so two runs
 * never move and delete the same medium in opposite directions. A second run
 * waits for the first and gives up after the wait timeout of the lock,
 * without touching anything. A dry run writes nothing and takes no lock.
 *
 * @param {Object} lockModel - The mongoose model of the lock collection.
 * @param {Object} params - The parameters of {@link relocate}.
 * @param {Object} [lockOptions] - Timing and owner of the lock, see
 *   `withMigrationLock`.
 * @returns {Promise<MigrationReport>}
 */
async function relocateExclusively(lockModel, params, lockOptions = {}) {
  if (params?.dryRun) {
    return relocate(params);
  }

  return withMigrationLock(
    lockModel,
    { ...lockOptions, key: RELOCATE_LOCK_KEY },
    () => relocate(params),
  );
}

/**
 * Empties the legacy tree — deliberately its own command, run only once the
 * import is verified. A file is removed only where a medium answers for its
 * legacy path; anything the import could not take, an unplaced booking document
 * above all, stays and goes into the report. The CLI never destroys what it did
 * not move.
 *
 * @param {Object} [params]
 * @param {boolean} [params.dryRun] - Whether to only rehearse.
 * @returns {Promise<MigrationReport>}
 */
async function purgeLegacy({ dryRun = false } = {}) {
  const report = new MigrationReport("purge-legacy", dryRun);
  const tenants = await TenantManager.getTenants(DOMAIN);

  const bookingDocumentRoots = Object.values(BOOKING_DOCUMENT).map(
    (type) => type.legacyFolder,
  );

  const scopes = [
    { tenantId: null, roots: LEGACY_ROOTS },
    ...tenants.map((tenant) => ({
      tenantId: tenant.id,
      roots: [...LEGACY_ROOTS, ...bookingDocumentRoots],
    })),
  ];

  for (const scope of scopes) {
    for (const root of scope.roots) {
      const files = await listLegacyTree({ tenantId: scope.tenantId, root });

      for (const file of files) {
        try {
          const media = await MediaManager.getMediaByLegacyPath(
            scope.tenantId,
            file.legacyPath,
            DOMAIN,
          );

          if (!media) {
            report.orphan(
              `${scope.tenantId || "instance"}:${file.legacyPath}`,
              "no medium holds this legacy path, left in place",
            );
            continue;
          }

          if (!dryRun) {
            await NextcloudManager.deleteFile({
              tenantID: scope.tenantId || undefined,
              filename: file.legacyPath,
            });
          }

          report.processedOne();
        } catch (error) {
          report.failed(
            `${scope.tenantId || "instance"}:${file.legacyPath}`,
            error,
          );
        }
      }
    }
  }

  return report;
}

module.exports = {
  backfillDimensions,
  cleanup,
  purgeImported,
  purgeLegacy,
  regenerate,
  relocate,
  relocateExclusively,
  verify,
};
