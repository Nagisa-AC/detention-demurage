/** The PDF tag and the name, as P12 draws a file row. */
export function FileName({ name }: { name: string }) {
  return (
    <span className="file-name">
      <span className="file-kind" aria-hidden="true">
        PDF
      </span>
      <span className="file-text">{name}</span>
    </span>
  );
}
