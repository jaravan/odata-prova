// What the draft tests share: the CAP and RAP draft services, their entities' keys, and the
// requests Fiori Elements sends.

import fs from "node:fs";
import path from "node:path";

// A draft-enabled CAP service, metadata as cds compiles it (see the fixture's README): Books
// (DraftRoot) composes Chapters (DraftNode), and associates Authors, which is not
// draft-enabled. The seed files have no draft columns.
const DRAFT_MODEL = path.join(import.meta.dirname, "fixtures", "DraftSrv");
const XML = fs.readFileSync(path.join(DRAFT_MODEL, "metadata.xml"), "utf8");

// What the tests read of a Books or Chapters row
type DraftRow = {
  title: string;
  IsActiveEntity: boolean;
  HasActiveEntity: boolean;
  HasDraftEntity: boolean;
  chapters: DraftRow[];
};
const BOOK = "b0000000-0000-4000-8000-000000000001";
const book = (active = true) => `Books(ID=${BOOK},IsActiveEntity=${active})`;

// The requests Fiori Elements V4 sends for Edit, changes, Save and Discard
const ACTION = (name: string) => `CatalogService.${name}`;
const LIST_FILTER =
  "$filter=(IsActiveEntity eq false or SiblingEntity/IsActiveEntity eq null)";

// A RAP-style V2 service: the draft annotations are V4 ones inside the V2 document, the
// actions are function imports named by path, and the associations join on IsActiveEntity
const DRAFT_V2_MODEL = path.join(import.meta.dirname, "fixtures", "DraftSrvV2");
const TRAVEL = "a0000000-0000-4000-8000-000000000001";
const travel = (active = true) =>
  `Travel(TravelUUID=guid'${TRAVEL}',IsActiveEntity=${active})`;
const JSON_ACCEPT = { accept: "application/json" };

export {
  DRAFT_MODEL,
  XML,
  BOOK,
  book,
  ACTION,
  LIST_FILTER,
  DRAFT_V2_MODEL,
  TRAVEL,
  travel,
  JSON_ACCEPT,
};
export type { DraftRow };
