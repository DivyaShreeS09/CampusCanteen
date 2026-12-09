"use client";

import Link from "next/link";
import { useRouter, usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import Icon from "@/components/icons";
import Logo from "@/components/logo";
import { BRAND } from "@/lib/brand";
import { useSession, logout } from "@/lib/session";
import { useCartCount } from "@/lib/cart";

/** True once the page has moved far enough for a see-through header to need a backing. */
function useScrolled() {
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const update = () => setScrolled(window.scrollY > 24);
    update();
    window.addEventListener("scroll", update, { passive: true });
    return () => window.removeEventListener("scroll", update);
  }, []);
  return scrolled;
}

/** `variant="landing"` lays the header over a full-width first section. */
export default function Layout({ children, variant }) {
  const router = useRouter();
  const pathname = usePathname();
  const { ready, user } = useSession();
  const isStudent = user?.role === "student";
  const isStaff = user?.role === "staff" || user?.role === "admin";
  const cartCount = useCartCount(isStudent ? user.id : null);
  const scrolled = useScrolled();
  const landing = variant === "landing";

  // A temporary password has to be replaced before anything else works.
  useEffect(() => {
    if (user?.mustChangePassword && pathname !== "/account") router.replace("/account");
  }, [user, pathname, router]);

  async function signOut() {
    await logout().catch(() => {});
    router.push("/login");
  }

  const links = [
    ["/", "Home", true],
    ["/menu", "Menu", true],
    ["/orders", "My Orders", !isStaff],
    ["/staff/orders", "Staff Panel", isStaff],
    ["/staff/settings", "Schedule", isStaff],
    ["/admin", "Admin", user?.role === "admin"],
  ].filter(([, , shown]) => shown);

  return (
    <div className={`appShell ${landing ? "appShellLanding" : ""}`}>
      <a href="#content" className="skipLink">Skip to content</a>
      <header className={`siteHeader ${landing ? "overHero" : ""} ${scrolled ? "scrolled" : ""}`}>
        <div className="siteHeaderInner">
          <Link href="/" className="siteBrand" aria-label={`${BRAND.name} home`}><Logo /></Link>

          <nav className="siteNav" aria-label="Main">
            {links.map(([href, label]) => (
              <Link key={href} href={href} aria-current={pathname === href ? "page" : undefined}>{label}</Link>
            ))}
          </nav>

          <div className="siteActions">
            {!isStaff && (
              <Link href="/menu?focus=search" className="headerIcon" aria-label="Search food"><Icon name="search" /></Link>
            )}
            {user ? (
              <div className="accountControls">
                <Link href="/account" className="accountName" title="Account settings">
                  <Icon name="user" size={18} />
                  <span>{isStaff ? `${user.role === "admin" ? "Admin" : "Staff"}: ${user.name}` : user.name}</span>
                </Link>
                <button type="button" className="headerButton" onClick={signOut}>Sign out</button>
              </div>
            ) : (
              ready && (
                <Link href="/login?role=student" className="headerButton"><Icon name="user" size={18} />Sign in</Link>
              )
            )}
            {ready && !isStaff && (
              <Link href="/checkout" className="cartLink">
                <Icon name="cart" size={18} />
                <span className="cartLabel">Cart</span>
                {/* Keyed by the number so a change is briefly highlighted. */}
                <span key={cartCount} className="cartCount">{cartCount > 99 ? "99+" : cartCount}</span>
                <span className="visuallyHidden">{cartCount === 1 ? "item" : "items"}</span>
              </Link>
            )}
          </div>
        </div>
      </header>

      <main id="content" className={landing ? "landingMain" : "pageWrap"}>{children}</main>
      <footer className="siteFoot"><Link href="/credits">Photo credits</Link></footer>
    </div>
  );
}
