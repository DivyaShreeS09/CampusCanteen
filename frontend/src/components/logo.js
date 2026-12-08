/* eslint-disable @next/next/no-img-element -- small, pre-sized brand files */
import { BRAND } from "@/lib/brand";

/** Cut from the supplied artwork; for dark backgrounds only. */
export default function Logo({ className = "" }) {
  return (
    <span className={`logo ${className}`}>
      <img src="/brand/mark.webp" alt="" width={341} height={250} className="logoMark" />
      <img src="/brand/wordmark.webp" alt={BRAND.name} width={631} height={100} className="logoWord" />
    </span>
  );
}
