import { createSignal, createUniqueId, For, Show } from "solid-js";
import type { CellValue } from "read-excel-file/universal";

const ROW_LIMIT = 500;
export const ROOM_SHEET_COLUMN_LIMIT = 50;

type Sheet = { name: string; rows: string[][]; cutRows: boolean; cutColumns: boolean };

function cellText(value: CellValue | null): string {
  if (value instanceof Date) {
    const iso = value.toISOString();
    return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso.slice(0, 16).replace("T", " ");
  }
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  return value == null ? "" : String(value);
}

export async function readRoomSpreadsheet(response: Response, signal: AbortSignal): Promise<Sheet[]> {
  const bytes = await response.arrayBuffer();
  signal.throwIfAborted();
  const { default: readWorkbook } = await import("read-excel-file/universal");
  signal.throwIfAborted();
  const sheets = await readWorkbook(bytes, { trim: false, worker: false });
  signal.throwIfAborted();
  if (sheets.length === 0) throw new Error("Workbook has no sheets");
  return sheets.map(({ sheet, data }) => cappedRoomSheet(sheet, data));
}

export function cappedRoomSheet(name: string, data: Iterable<(CellValue | null)[]>): Sheet {
  const rows: string[][] = [];
  let width = 0;
  let cutRows = false;
  let cutColumns = false;
  for (const row of data) {
    if (row.length > ROOM_SHEET_COLUMN_LIMIT) cutColumns = true;
    if (rows.length === ROW_LIMIT) {
      cutRows = true;
      if (cutColumns) break;
      continue;
    }
    const cells = row.slice(0, ROOM_SHEET_COLUMN_LIMIT).map(cellText);
    width = Math.max(width, cells.length);
    rows.push(cells);
  }
  for (const row of rows) {
    while (row.length < width) row.push("");
  }
  return { name, rows, cutRows, cutColumns };
}

function columnName(index: number) {
  const letter = String.fromCharCode(65 + index % 26);
  return index < 26 ? letter : "A" + letter; // The preview ends at AX.
}

export function RoomSpreadsheetPreview(props: { sheets: Sheet[] }) {
  const [active, setActive] = createSignal(0);
  const id = createUniqueId();
  const sheet = () => props.sheets[active()]!;
  const hasTabs = () => props.sheets.length > 1;
  const cut = () => [
    sheet().cutRows ? ROW_LIMIT + " rows" : "",
    sheet().cutColumns ? ROOM_SHEET_COLUMN_LIMIT + " columns" : "",
  ].filter(Boolean).join(" and ");

  return <div class="room-file-sheet">
    <Show when={hasTabs()}>
      <div class="room-file-sheet-tabs" role="tablist" aria-label="Sheets">
        <For each={props.sheets}>{(entry, index) =>
          <button type="button" role="tab" id={id + "-tab-" + index()} aria-controls={id} aria-selected={active() === index()} onClick={() => setActive(index())}>
            {entry.name}
          </button>
        }</For>
      </div>
    </Show>
    <div class="room-file-sheet-panel" id={id} role={hasTabs() ? "tabpanel" : undefined} aria-labelledby={hasTabs() ? id + "-tab-" + active() : undefined}>
      <Show when={cut()}>{(limit) =>
        <p class="room-file-sheet-note">Showing first {limit()} — download for full file</p>
      }</Show>
      <Show when={sheet()} keyed>{(entry) =>
        <Show when={entry.rows.length > 0} fallback={<p class="room-file-sheet-note">This sheet is empty.</p>}>
          <div class="room-file-sheet-scroll">
            <table aria-label={entry.name}>
              <thead>
                <tr>
                  <td />
                  <For each={entry.rows[0]}>{(_, index) => <th scope="col">{columnName(index())}</th>}</For>
                </tr>
              </thead>
              <tbody>
                <For each={entry.rows}>{(row, index) =>
                  <tr>
                    <th scope="row">{index() + 1}</th>
                    <For each={row}>{(cell) => <td>{cell}</td>}</For>
                  </tr>
                }</For>
              </tbody>
            </table>
          </div>
        </Show>
      }</Show>
    </div>
  </div>;
}
