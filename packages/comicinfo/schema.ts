// The pinned ComicInfo schema: Anansi ComicInfo v2.0, the latest stable (non-draft) version.
// Source: https://github.com/anansi-project/comicinfo/blob/75d00db57927bf6776717fc1060cb7f594186cb3/schema/v2.0/ComicInfo.xsd
// The XSD is vendored next to this file (schema/ComicInfo-v2.0.xsd). tests/comicinfo-xml.test.ts checks that this
// table matches it element for element, so a change to either one fails the tests.

export const COMICINFO_SCHEMA = {
  name: "Anansi ComicInfo",
  version: "2.0",
  sourceCommit: "75d00db57927bf6776717fc1060cb7f594186cb3",
  xsdFile: "schema/ComicInfo-v2.0.xsd",
  xsdSha256: "3d9109effff705014f5f6076d92b0ad8c8dad90d993f2592d744c10bad45311c",
} as const;

export const YES_NO = ["Unknown", "No", "Yes"] as const;
export const MANGA = ["Unknown", "No", "Yes", "YesAndRightToLeft"] as const;
export const AGE_RATING = [
  "Unknown",
  "Adults Only 18+",
  "Early Childhood",
  "Everyone",
  "Everyone 10+",
  "G",
  "Kids to Adults",
  "M",
  "MA15+",
  "Mature 17+",
  "PG",
  "R18+",
  "Rating Pending",
  "Teen",
  "X18+",
] as const;
export const PAGE_TYPE = [
  "FrontCover",
  "InnerCover",
  "Roundup",
  "Story",
  "Advertisement",
  "Editorial",
  "Letters",
  "Preview",
  "BackCover",
  "Other",
  "Deleted",
] as const;

export type YesNo = (typeof YES_NO)[number];
export type MangaValue = (typeof MANGA)[number];
export type AgeRating = (typeof AGE_RATING)[number];
export type PageType = (typeof PAGE_TYPE)[number];

/** Value kinds of the scalar ComicInfo elements, named after their XSD types. */
export type FieldKind =
  "string" | "int" | "YesNo" | "Manga" | "AgeRating" | "Rating";

/** Every scalar element of the ComicInfo sequence, in schema order. `Pages` sits between AgeRating and CommunityRating. */
export const COMICINFO_FIELDS = [
  ["Title", "string"],
  ["Series", "string"],
  ["Number", "string"],
  ["Count", "int"],
  ["Volume", "int"],
  ["AlternateSeries", "string"],
  ["AlternateNumber", "string"],
  ["AlternateCount", "int"],
  ["Summary", "string"],
  ["Notes", "string"],
  ["Year", "int"],
  ["Month", "int"],
  ["Day", "int"],
  ["Writer", "string"],
  ["Penciller", "string"],
  ["Inker", "string"],
  ["Colorist", "string"],
  ["Letterer", "string"],
  ["CoverArtist", "string"],
  ["Editor", "string"],
  ["Publisher", "string"],
  ["Imprint", "string"],
  ["Genre", "string"],
  ["Web", "string"],
  ["PageCount", "int"],
  ["LanguageISO", "string"],
  ["Format", "string"],
  ["BlackAndWhite", "YesNo"],
  ["Manga", "Manga"],
  ["Characters", "string"],
  ["Teams", "string"],
  ["Locations", "string"],
  ["ScanInformation", "string"],
  ["StoryArc", "string"],
  ["SeriesGroup", "string"],
  ["AgeRating", "AgeRating"],
  ["CommunityRating", "Rating"],
  ["MainCharacterOrTeam", "string"],
  ["Review", "string"],
] as const satisfies readonly (readonly [string, FieldKind])[];

export type FieldName = (typeof COMICINFO_FIELDS)[number][0];

type KindOf<N extends FieldName> = Extract<
  (typeof COMICINFO_FIELDS)[number],
  readonly [N, FieldKind]
>[1];
type ValueOfKind<K extends FieldKind> = K extends "string"
  ? string
  : K extends "int"
    ? number
    : K extends "YesNo"
      ? YesNo
      : K extends "Manga"
        ? MangaValue
        : K extends "AgeRating"
          ? AgeRating
          : string; // Rating: kept as the decimal text so no precision is lost

/** Typed values of the scalar ComicInfo elements. `Number` stays a string: no lossy numeric cast. */
export type ComicInfoFields = { [N in FieldName]?: ValueOfKind<KindOf<N>> };

export const FIELD_KIND: ReadonlyMap<string, FieldKind> = new Map(
  COMICINFO_FIELDS,
);

/**
 * The XSD `default` of each scalar element, as lexical text. A schema-aware reader gives an empty element
 * (`<Count/>`) this value. CommunityRating has none.
 */
export const FIELD_DEFAULTS: Readonly<Partial<Record<FieldName, string>>> = {
  ...Object.fromEntries(
    COMICINFO_FIELDS.filter(([, kind]) => kind === "string").map(([name]) => [
      name,
      "",
    ]),
  ),
  Count: "-1",
  Volume: "-1",
  AlternateCount: "-1",
  Year: "-1",
  Month: "-1",
  Day: "-1",
  PageCount: "0",
  BlackAndWhite: "Unknown",
  Manga: "Unknown",
  AgeRating: "Unknown",
};

/** Schema order of the elements of the ComicInfo sequence, including Pages. */
export const ELEMENT_ORDER: readonly string[] = (() => {
  const names: string[] = COMICINFO_FIELDS.map(([name]) => name);
  names.splice(names.indexOf("AgeRating") + 1, 0, "Pages");
  return names;
})();

/** Attributes of a <Page> element (ComicPageInfo) and their XSD types. */
export const PAGE_ATTRIBUTES = [
  ["Image", "int"],
  ["Type", "ComicPageType"],
  ["DoublePage", "boolean"],
  ["ImageSize", "long"],
  ["Key", "string"],
  ["Bookmark", "string"],
  ["ImageWidth", "int"],
  ["ImageHeight", "int"],
] as const;

export type PageAttributeName = (typeof PAGE_ATTRIBUTES)[number][0];

export interface ComicPageInfo {
  Image: number;
  /** Space-separated list of page types (the XSD type is a list). */
  Type?: PageType[];
  DoublePage?: boolean;
  /** xs:long, kept as decimal text because it can exceed Number.MAX_SAFE_INTEGER. */
  ImageSize?: string;
  Key?: string;
  Bookmark?: string;
  ImageWidth?: number;
  ImageHeight?: number;
}
