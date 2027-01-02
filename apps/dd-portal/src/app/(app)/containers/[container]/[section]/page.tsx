import { isContainerSection } from "../../../../../containers-view";
import { MissingRecord } from "../../../../../state-views";
import { ContainerPage } from "../../container-page";

export default async function ContainerSectionPage({ params }: { params: Promise<{ container: string; section: string }> }) {
  const { container, section } = await params;
  if (!isContainerSection(section)) return <MissingRecord />;
  return <ContainerPage param={container} section={section} />;
}
