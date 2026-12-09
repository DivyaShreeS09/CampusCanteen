import Layout from "@/components/layout";
import { PageHead } from "@/components/ui";
import { PHOTO_CREDITS } from "@/data/photoCredits";

export const metadata = { title: "Photo credits" };

export default function CreditsPage() {
  return (
    <Layout>
      <PageHead kicker="About" title="Photo credits" sub="The photographs on the demonstration menu are pictures of the dishes from Wikimedia Commons. They illustrate each dish and are not photographs of this canteen's own food." />
      <div className="tableWrap" tabIndex={0} role="region" aria-label="Photo credits">
        <table className="dataTable creditsTable">
          <thead>
            <tr><th scope="col">Dish</th><th scope="col">Photographer</th><th scope="col">Licence</th><th scope="col">Source</th></tr>
          </thead>
          <tbody>
            {PHOTO_CREDITS.map((p) => (
              <tr key={p.file}>
                <th scope="row">{p.item}</th>
                <td>{p.author}</td>
                <td>{p.licenseUrl ? <a href={p.licenseUrl} rel="noopener noreferrer">{p.license}</a> : p.license}</td>
                <td><a href={p.source} rel="noopener noreferrer">{p.title}</a></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="creditsNote">Each picture was cropped to a 4:3 frame and compressed; nothing else was changed. Staff can replace any of them from the menu manager.</p>
    </Layout>
  );
}
