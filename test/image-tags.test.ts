import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

// The git ls-remote lines of the repository's tags, as the release workflow reads them
const REFS = ["v1.2.3", "v1.2.4", "v1.9.0", "v1.10.0", "v2.0.0", "v2.1.0-rc.1", "latest"]
  .map(tag => `0123abcd\trefs/tags/${tag}`)
  .join("\n");

const tagsFor = (version: string) =>
  execFileSync("bash", ["scripts/image-tags.sh", "img", version], { input: REFS })
    .toString()
    .trim()
    .split(",");

describe("image tags of a release", () => {
  it("moves X.Y, X and latest to the newest stable release", () => {
    expect(tagsFor("2.0.0")).toEqual(["img:2.0.0", "img:2.0", "img:2", "img:latest"]);
  });

  it("moves X.Y and X, but not latest, for the newest release of an older major version", () => {
    expect(tagsFor("1.10.0")).toEqual(["img:1.10.0", "img:1.10", "img:1"]);
  });

  it("moves only X.Y when a newer release of the same major version exists", () => {
    expect(tagsFor("1.2.4")).toEqual(["img:1.2.4", "img:1.2"]);
  });

  it("moves no floating tag for an older patch release", () => {
    expect(tagsFor("1.2.3")).toEqual(["img:1.2.3"]);
  });
});
