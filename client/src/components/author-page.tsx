/**
 * @module components/author-page
 *
 * The author's shell with a page inside, both downloaded on demand. The page waits INSIDE the shell, so
 * the sidebar stays in place while the next section is loading.
 */
import type { ReactNode } from "react";
import { useLocation } from "wouter";
import { PageSlot, lazyPage } from "@/components/lazy-page";

const AuthorLayout = lazyPage<{ children: ReactNode }>(() =>
  import("@/pages/author/layout").then((module) => ({ default: module.AuthorLayout })));

export function AuthorPage({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  return (
    <PageSlot resetKey={location}>
      <AuthorLayout>
        <PageSlot resetKey={location}>{children}</PageSlot>
      </AuthorLayout>
    </PageSlot>
  );
}
