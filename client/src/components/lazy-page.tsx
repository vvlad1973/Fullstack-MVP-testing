/**
 * @module components/lazy-page
 *
 * Pages that are downloaded when they are opened (FIX-031): the author's, the reviewer's and the
 * full-screen windows. The sign-in form, the home page and the learner's pages stay in the start file.
 */
import { Component, Suspense, lazy, type ComponentType, type LazyExoticComponent, type ReactNode } from "react";
import { Card, CardBody, Text } from "@skillum/ui-kit";
import { LoadingState } from "@/components/loading-state";
import { PageLoadError, loadPage } from "@/lib/stale-chunk";

/**
 * A page in a file of its own.
 *
 * @param load the dynamic import of the module whose default export is the page
 */
export function lazyPage<P>(
  load: () => Promise<{ default: ComponentType<P> }>,
): LazyExoticComponent<ComponentType<P>> {
  return lazy(() => loadPage(load));
}

interface PageSlotProps {
  /** Changes with the address: a page that failed to load must not block the next one. */
  resetKey: string;
  children: ReactNode;
}

/** The place a page is shown in: waiting while its file is on the way, a message when it did not come. */
export class PageSlot extends Component<PageSlotProps, { error: unknown }> {
  state: { error: unknown } = { error: null };

  static getDerivedStateFromError(error: unknown): { error: unknown } {
    return { error };
  }

  componentDidUpdate(previous: PageSlotProps): void {
    if (this.state.error && previous.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  render(): ReactNode {
    const { error } = this.state;
    // An error of the page itself is not ours to hide: it goes on as if there were no boundary here.
    if (error && !(error instanceof PageLoadError)) throw error;
    if (error) {
      return (
        <Card variant="outlined" data-testid="page-load-error">
          <CardBody>
            <Text variant="body-s" tone="muted">Не удалось загрузить раздел. Обновите страницу.</Text>
          </CardBody>
        </Card>
      );
    }
    return <Suspense fallback={<LoadingState message="Загрузка…" />}>{this.props.children}</Suspense>;
  }
}
