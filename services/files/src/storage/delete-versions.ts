// Deletion in the versioned raw bucket (§7.8). A plain DeleteObject there only hides the object behind a delete marker
// and keeps its bytes. The FRs that delete raw objects (FR-FILE-04 abort, FR-FILE-05 quarantine move, FR-FILE-10 orphan
// sweep, FR-FILE-12 retention purge) mean the data itself, so every stored version goes.
import { DeleteObjectCommand, ListObjectVersionsCommand, type S3Client } from "@aws-sdk/client-s3";

/** Removes every version of `key`. Safe to repeat: nothing stored is not an error, and a crash is finished by a rerun. */
export async function deleteAllVersions(s3: S3Client, bucket: string, key: string): Promise<void> {
  const versions: string[] = [];
  const markers: string[] = [];
  let next: { KeyMarker: string | undefined; VersionIdMarker: string | undefined } | undefined;
  do {
    const page = await s3.send(new ListObjectVersionsCommand({ Bucket: bucket, Prefix: key, ...next }));
    const own = (all: readonly { Key?: string | undefined; VersionId?: string | undefined }[] | undefined): string[] =>
      (all ?? []).flatMap((v) => (v.Key === key && v.VersionId !== undefined ? [v.VersionId] : []));
    versions.push(...own(page.Versions));
    markers.push(...own(page.DeleteMarkers));
    next =
      page.IsTruncated === true
        ? { KeyMarker: page.NextKeyMarker, VersionIdMarker: page.NextVersionIdMarker }
        : undefined;
  } while (next !== undefined);
  // Markers last: removing one first would make an older version readable again for a moment.
  for (const id of [...versions, ...markers]) {
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key, VersionId: id }));
  }
}
