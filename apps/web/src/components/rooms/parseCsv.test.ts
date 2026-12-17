import { expect, it } from "vitest";
import { parseCsv } from "./parseCsv";

it.each([
  ['Name,Address\nAda,"12 First St, Paris"', [["Name", "Address"], ["Ada", "12 First St, Paris"]]],
  ['"First\r\nline; still first field",Notes\r\nAda,"She said ""hi""\nand left"\rBob, next \n',
    [["First\r\nline; still first field", "Notes"], ["Ada", 'She said "hi"\nand left'], ["Bob", " next "]]],
  ['Name;Address;Notes\r\nAda;"12; First St, Paris";"a\r\nb"\r\n',
    [["Name", "Address", "Notes"], ["Ada", "12; First St, Paris", "a\r\nb"]]],
  ["A;B,C\nlast,,", [["A;B", "C"], ["last", "", ""]]],
  ['""\n\n', [[""], [""]]],
  ["", []],
] as const)("parses %j into records and fields", (text, rows) => {
  expect(parseCsv(text)).toEqual(rows);
});
