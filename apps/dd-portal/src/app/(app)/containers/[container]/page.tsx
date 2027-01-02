import { ContainerPage } from "../container-page";

export default async function ContainerRecordPage({ params }: { params: Promise<{ container: string }> }) {
  return <ContainerPage param={(await params).container} section="record" />;
}
