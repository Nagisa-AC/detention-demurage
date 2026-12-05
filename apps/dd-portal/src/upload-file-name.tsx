/** The name, with the PDF tag P12 draws only when the name is a PDF's. */
export function FileName({ name }: { name: string }) {
  return (
    <span className="file-name">
      {name.toLowerCase().endsWith(".pdf") ? (
        <span className="file-kind" aria-hidden="true">
          PDF
        </span>
      ) : null}
      <span className="file-text">{name}</span>
    </span>
  );
}
