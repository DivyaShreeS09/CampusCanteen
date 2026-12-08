"use client";

import { Suspense } from "react";
import Layout from "@/components/layout";
import { Skeletons } from "@/components/ui";
import { useSession } from "@/lib/session";
import StudentMenu from "@/components/studentMenu";
import MenuManager from "@/components/menuManager";

function MenuContent() {
  const { ready, user } = useSession();
  if (!ready) return <Skeletons count={3} height={160} label="Loading menu" />;
  if (user && user.role !== "student") return <MenuManager user={user} />;
  return <StudentMenu />;
}

export default function MenuPage() {
  return (
    <Layout>
      <Suspense fallback={<Skeletons label="Loading menu" />}>
        <MenuContent />
      </Suspense>
    </Layout>
  );
}
