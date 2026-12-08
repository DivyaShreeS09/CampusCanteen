import "./globals.css";
import { BRAND } from "@/lib/brand";

export const metadata = {
  title: `${BRAND.name} — ${BRAND.tagline}`,
  description: "Order your favourites online, pay after the counter confirms and collect when ready.",
  applicationName: BRAND.name,
};

export const viewport = { themeColor: "#100d0b" };

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
