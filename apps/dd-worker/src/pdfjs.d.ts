declare module "pdfjs-dist/legacy/build/pdf.mjs" {
  export const GlobalWorkerOptions: { workerSrc: string };
  export const AnnotationMode: { DISABLE: number };
  export const OPS: Record<
    | "save"
    | "restore"
    | "transform"
    | "paintFormXObjectBegin"
    | "paintFormXObjectEnd"
    | "beginText"
    | "setTextMatrix"
    | "setFont"
    | "setCharSpacing"
    | "setWordSpacing"
    | "setHScale"
    | "setLeading"
    | "setTextRise"
    | "moveText"
    | "setLeadingMoveText"
    | "nextLine"
    | "showText",
    number
  >;
  export function getDocument(input: { data: Uint8Array; verbosity?: number; maxImageSize?: number }): {
    promise: Promise<{
      numPages: number;
      getPage(number: number): Promise<{
        getTextContent(): Promise<{ items: readonly { str?: string }[] }>;
        getOperatorList(input: { annotationMode: number }): Promise<{ fnArray: readonly number[]; argsArray: readonly unknown[] }>;
        commonObjs: { has(id: string): boolean; get(id: string): unknown };
        cleanup(): void;
      }>;
      cleanup(): Promise<void>;
    }>;
    destroy(): Promise<void>;
  };
}
