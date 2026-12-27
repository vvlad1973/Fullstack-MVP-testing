/**
 * @module server/services/scorm-export
 * @description Builds the SCORM archive of a test for the export route: assembles the content,
 * decides on telemetry and packs the archive. Nothing is written to the database here — the caller
 * records the package once the archive exists, together with the publication when the export
 * publishes the test. A build that fails therefore leaves neither a published test nor a package
 * that no file carries.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { telemetryBaseUrl } from "../config";
import { buildScormExportData, ScormBuildError } from "../scorm/build-export-data";
import { generateScormPackage } from "../scorm-exporter";
import type { NewScormPackage } from "../storage/tests-repository";
import type { PreparedRelease } from "./test-snapshot";

/** What to build. */
export interface ScormArchiveRequest {
  testId: string;
  /** Recorded as the author of the package. */
  createdBy: string;
  /** The publication the export is about to write. */
  release?: PreparedRelease;
  /** Without a release: bake the active published version rather than the working draft. */
  published?: boolean;
}

/** A built archive and the record it needs. */
export interface ScormArchive {
  testId: string;
  title: string;
  buffer: Buffer;
  /** The package to record; `null` when the test sends no telemetry and has none. */
  scormPackage: NewScormPackage | null;
}

/**
 * Build the archive of a test.
 *
 * Telemetry is a setting of the TEST («Интеграция», «Отправлять телеметрию о прохождении»), read
 * from the same version the package is baked from; the address it is sent to is a setting of the
 * INSTANCE (`scorm.telemetryBaseUrl`).
 *
 * @param request what to build
 * @returns the archive
 * @throws {ScormBuildError} the test is missing, its design template is not supported, or it sends
 *   telemetry and the instance has no address for it: such a package would report into nowhere, and
 *   the author would learn about it from an empty analytics screen
 */
export async function buildScormArchive(request: ScormArchiveRequest): Promise<ScormArchive> {
  const data = await buildScormExportData(request.testId, {
    source: "export",
    version: request.published ? "published" : undefined,
    release: request.release,
  });
  const { test } = data;

  let scormPackage: NewScormPackage | null = null;
  if (test.telemetryEnabled === true) {
    const apiBaseUrl = telemetryBaseUrl();
    if (!apiBaseUrl) {
      throw new ScormBuildError(
        "Телеметрия включена в настройках теста, но адрес приёма телеметрии не задан в конфигурации системы (scorm.telemetryBaseUrl или server.appUrl)",
        422,
        "telemetryBaseUrl",
      );
    }
    scormPackage = {
      id: randomUUID(),
      testId: test.id,
      testTitle: test.title,
      testMode: test.mode || "standard",
      secretKey: randomBytes(32).toString("hex"),
      apiBaseUrl,
      exportedAt: new Date(),
      createdBy: request.createdBy,
      isActive: true,
    };
  }

  const buffer = await generateScormPackage({
    ...data,
    telemetry: scormPackage
      ? {
        enabled: true,
        packageId: scormPackage.id,
        secretKey: scormPackage.secretKey,
        apiBaseUrl: scormPackage.apiBaseUrl,
      }
      : null,
  });
  return { testId: test.id, title: test.title, buffer, scormPackage };
}
