/** Sample audit limits. No AWS import, so the public form checks files with the numbers the server uses. */
export { UPLOAD_MAX_BYTES as SAMPLE_MAX_BYTES, UPLOAD_MIN_BYTES as SAMPLE_MIN_BYTES } from "./upload-limits";
export const SAMPLE_MAX_FILES = 10;
/** All the files of one submission together, by their declared sizes. Each signed POST is capped at its file's declared size. */
export const SAMPLE_MAX_TOTAL_BYTES = 100 * 1024 * 1024;
export const SAMPLE_EMAIL_MAX = 254;
export const SAMPLE_NAME_MAX = 100;
export const SAMPLE_COMPANY_MAX = 150;
/** The JSON body of any sample audit request. Ten 200-character file names fit several times over. */
export const SAMPLE_BODY_MAX_BYTES = 16 * 1024;
