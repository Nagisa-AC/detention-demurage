import type { ReactNode, TableHTMLAttributes } from "react";
import { CodeText } from "./code-text";
import styles from "./styles";

type Base = {
  key: string;
  header: string;
  /** With `stack="beside"`: the cell sits in the row's unlabelled top group, after the first cell. */
  stackLead?: boolean;
};

/** Text cells. Numeric cells are right-aligned with tabular figures. Code cells use CodeText. */
export type Column<Row> =
  | (Base & { kind?: "text"; cell: (row: Row) => ReactNode })
  | (Base & { kind: "numeric"; cell: (row: Row) => ReactNode })
  | (Base & { kind: "code"; cell: (row: Row) => string });

export type TableProps<Row> = Omit<TableHTMLAttributes<HTMLTableElement>, "children"> & {
  /** Names the table for screen readers. */
  label: string;
  columns: readonly Column<Row>[];
  rows: readonly Row[];
  rowKey: (row: Row) => string;
  /** The row that is open beside the table. It gets aria-current="true". */
  selected?: string;
  /** Shown in place of the rows when there are none. */
  empty: ReactNode;
  /**
   * Below 760px, each row becomes a block and each cell is led by its column header, so the page never scrolls sideways.
   * `"beside"` puts each header to the left of its value instead, and shows the first cell (and any `stackLead`
   * cells) unlabelled at the top of the row, as on the customer page.
   */
  stack?: boolean | "beside";
};

export function Table<Row>({ label, columns, rows, rowKey, selected, empty, stack = false, className, ...rest }: TableProps<Row>) {
  return (
    <div className={styles.tableWrap}>
      <table
        {...rest}
        aria-label={label}
        className={[styles.table, stack === false ? undefined : styles.tableStack, stack === "beside" ? styles.tableBeside : undefined, className]
          .filter(Boolean)
          .join(" ")}
      >
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column.key} scope="col" className={column.kind === "numeric" ? styles.numeric : undefined}>
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td className={styles.emptyCell} colSpan={columns.length}>
                {empty}
              </td>
            </tr>
          ) : (
            rows.map((row) => {
              const key = rowKey(row);
              return (
                <tr key={key} aria-current={key === selected ? "true" : undefined}>
                  {columns.map((column, index) => {
                    const lead = stack === "beside" && (index === 0 || column.stackLead === true);
                    return (
                      <td
                        key={column.key}
                        className={[column.kind === "numeric" ? styles.numeric : undefined, lead ? styles.stackLead : undefined].filter(Boolean).join(" ") || undefined}
                        data-label={stack !== false && !lead && column.header !== "" ? column.header : undefined}
                      >
                        {column.kind === "code" ? <CodeText>{column.cell(row)}</CodeText> : column.cell(row)}
                      </td>
                    );
                  })}
                </tr>
              );
            })
          )}
        </tbody>
      </table>
    </div>
  );
}
