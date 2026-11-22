import type { ReactNode } from "react";
import "./style.css";
export const metadata = {
  title: "Manga Tracker",
  description: "English manga release calendar and collection",
};
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header>
          <div className="brand">
            <b aria-hidden="true">巻</b> Manga Tracker
          </div>
          <small>English edition catalog</small>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
import "./catalog.css";
