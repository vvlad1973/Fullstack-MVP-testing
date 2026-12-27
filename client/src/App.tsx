import { useSyncExternalStore } from "react";
import { Switch, Route, Redirect, useLocation } from "wouter";
import { ToastProvider } from "@skillum/ui-kit";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "@/components/theme-provider";
import { AuthProvider, useAuth } from "@/lib/auth";
import { AuthorPage } from "@/components/author-page";
import { PageSlot, lazyPage } from "@/components/lazy-page";
import { LoadingState } from "@/components/loading-state";
import { isScopeViolation, subscribeScopeViolation } from "@/lib/magic-scope";
import { IMPORT_CAPABILITIES, type Capability } from "@shared/access";
import NotFound from "@/pages/not-found";
import NoAccessPage from "@/pages/no-access";
import LoginPage from "@/pages/login";
import HomeRoute from "@/pages/home";
import ForgotPasswordPage from "@/pages/forgot-password";
import ResetPasswordPage from "@/pages/reset-password";
import FirstLoginPage from "@/pages/first-login";
import LearnerTestListPage from "@/pages/learner/test-list";
import TakeTestPage from "@/pages/learner/take-test";
import ResultPage from "@/pages/learner/result";
import HistoryPage from "@/pages/learner/history";
import { LearnerLayout } from "@/pages/learner/layout";
import {
  ANALYTICS_BANK_QUESTION_ROUTE,
  ANALYTICS_QUESTION_ROUTE,
  ANALYTICS_ROUTE,
  ANALYTICS_RUN_ROUTE,
  ANALYTICS_TEST_ROUTE,
  LEGACY_TEST_ANALYTICS_ROUTE,
} from "@/lib/analytics-paths";

// FIX-031: everything outside sign-in, the home page and the learner's pages is downloaded when it is
// opened. `tests/client-entry-graph.test.ts` guards the list.
const ContentPage = lazyPage(() => import("@/pages/author/content"));
const TestsPage = lazyPage(() => import("@/pages/author/tests"));
const AuthorTemplatesPage = lazyPage(() => import("@/pages/author/templates"));
const AnalyticsPage = lazyPage(() => import("@/pages/author/analytics"));
const TestAnalyticsPage = lazyPage(() => import("@/pages/author/test-analytics"));
const BankQuestionAnalyticsPage = lazyPage(() => import("@/pages/author/bank-question-analytics"));
const DebugPlayerPage = lazyPage(() => import("@/features/tests/debug-player/debug-player-page"));
const SimReplayPage = lazyPage(() => import("@/features/sim-replay/replay-page"));
const SimEditorPage = lazyPage(() => import("@/features/sim-editor/window/editor-window"));
const ReviewPlayerPage = lazyPage(() => import("@/pages/review/review-player-page"));
const UsersPage = lazyPage(() => import("@/pages/author/users"));
const GroupsPage = lazyPage(() => import("@/pages/author/groups"));
const ImportPage = lazyPage(() => import("@/pages/author/import"));
const LogsPage = lazyPage(() => import("@/pages/author/logs"));
const LegacyTestAnalyticsRedirect = lazyPage<object>(() =>
  import("@/features/analytics/levels/legacy-test-analytics-redirect")
    .then((module) => ({ default: module.LegacyTestAnalyticsRedirect })));

/** A page that takes the whole window: no author's shell around it. */
function WindowPage({ children }: { children: React.ReactNode }) {
  const [location] = useLocation();
  return <PageSlot resetKey={location}>{children}</PageSlot>;
}

export function ProtectedRoute({
  children,
  requiredPermission,
}: {
  children: React.ReactNode;
  /**
   * The capability the route needs; a list means ANY of them — the «Импорт» section opens with
   * any import right and then offers only the file kinds the user may load (stage E6).
   */
  requiredPermission?: Capability | readonly Capability[];
}) {
  const { user, isLoading, can } = useAuth();
  const [location] = useLocation();
  const scopeViolated = useSyncExternalStore(subscribeScopeViolation, isScopeViolation, () => false);

  if (isLoading) {
    return <LoadingState message="Loading..." />;
  }

  if (!user) {
    return <Redirect to="/login" />;
  }

  // A session opened by an assignment link is access to ONE test. Two routes stay
  // open: that test and a result page — ownership of the attempt is the server's
  // call, so the client does not duplicate the check. Everything else, including
  // the first-login gate below, is outside the link's remit, and the way out of the
  // test is a full authentication — so send the learner straight to the login form
  // instead of an intermediate "you cannot go there" screen.
  if (user.magicScope) {
    // PRD-52: ревью-ссылка открывает ОДИН экран — окно рецензирования своего теста;
    // ссылка на прохождение, как и раньше, только сам тест и страницу результата.
    const testPath = user.magicScope.purpose === "review"
      ? `/review/tests/${user.magicScope.testId}`
      : `/learner/test/${user.magicScope.testId}`;
    // Wouter matches a route with an optional trailing slash, so `/learner/test/t1/`
    // is the same page as `/learner/test/t1` — compare without it, or the learner
    // gets bounced to the login form while standing on their own test.
    const path = location.replace(/\/+$/, "") || "/";
    const insideScope = !scopeViolated && (
      path === testPath
      || (user.magicScope.purpose !== "review" && path.startsWith("/learner/result/"))
    );
    if (!insideScope) return <Redirect to="/login" />;
    return <>{children}</>;
  }

  // Проверка первого входа: нужно согласие GDPR или смена пароля
  if (!user.gdprConsent || user.mustChangePassword) {
    return <FirstLoginPage mustChangePassword={user.mustChangePassword ?? false} />;
  }

  // PRD-13: доступ к маршруту по праву (capability), а не по жёсткой роли.
  // PRD-25 FR-19: отказ ведёт на главную. Раньше здесь выбиралась «самая
  // привилегированная доступная область», и когда таковой не было, приходилось
  // рисовать экран «нет доступа», иначе редирект зациклился бы. Теперь у любого
  // аутентифицированного пользователя есть куда приземлиться: главная сама
  // покажет «нет доступа», если ей нечего показать (FR-18).
  const required: readonly Capability[] = requiredPermission === undefined
    ? []
    : typeof requiredPermission === "string" ? [requiredPermission] : requiredPermission;
  if (required.length > 0 && !required.some((capability) => can(capability))) {
    return location === "/" ? <NoAccessPage /> : <Redirect to="/" />;
  }

  return <>{children}</>;
}

function Router() {
  return (
    <Switch>
      {/* PRD-25: «/» — настоящая страница, а не редирект по ролям. */}
      <Route path="/">
        <ProtectedRoute>
          <HomeRoute />
        </ProtectedRoute>
      </Route>
      <Route path="/login" component={LoginPage} />
      <Route path="/forgot-password" component={ForgotPasswordPage} />
      <Route path="/reset-password" component={ResetPasswordPage} />

      <Route path="/author/content">
        <ProtectedRoute requiredPermission="topics.manage">
          <AuthorPage>
            <ContentPage />
          </AuthorPage>
        </ProtectedRoute>
      </Route>

      {/* PRD-16: «Темы» и «Вопросы» объединены в единый раздел «Темы и вопросы».
         Старые маршруты редиректят на /author/content (закладки/ссылки не падают). */}
      <Route path="/author/topics"><Redirect to="/author/content" /></Route>
      <Route path="/author/questions"><Redirect to="/author/content" /></Route>

      <Route path="/author/tests">
        <ProtectedRoute requiredPermission="tests.read">
          <AuthorPage>
            <TestsPage />
          </AuthorPage>
        </ProtectedRoute>
      </Route>

      <Route path="/author/templates">
        <ProtectedRoute requiredPermission="adminTemplates.manage">
          <AuthorPage>
            <AuthorTemplatesPage />
          </AuthorPage>
        </ProtectedRoute>
      </Route>

      {/* Э2: три уровня аналитики — общая, тест, вопрос в тесте. Вопрос — та же страница теста:
          разбор вопроса пока живёт в ней (отдельную страницу уровня делает Э3). */}
      {/* PRD-70 FR-40: вопрос банка — по всем тестам читателя. */}
      {/* Шаг П6 (П6-9): воспроизведение прогона — полноэкранная страница своей вкладки, без авторской оболочки. */}
      <Route path={ANALYTICS_RUN_ROUTE}>
        <ProtectedRoute requiredPermission="analytics.read">
          <WindowPage><SimReplayPage /></WindowPage>
        </ProtectedRoute>
      </Route>

      <Route path={ANALYTICS_BANK_QUESTION_ROUTE}>
        <ProtectedRoute requiredPermission="analytics.read">
          <AuthorPage>
            <BankQuestionAnalyticsPage />
          </AuthorPage>
        </ProtectedRoute>
      </Route>

      <Route path={ANALYTICS_QUESTION_ROUTE}>
        <ProtectedRoute requiredPermission="analytics.read">
          <AuthorPage>
            <TestAnalyticsPage />
          </AuthorPage>
        </ProtectedRoute>
      </Route>

      <Route path={ANALYTICS_TEST_ROUTE}>
        <ProtectedRoute requiredPermission="analytics.read">
          <AuthorPage>
            <TestAnalyticsPage />
          </AuthorPage>
        </ProtectedRoute>
      </Route>

      <Route path={ANALYTICS_ROUTE}>
        <ProtectedRoute requiredPermission="analytics.read">
          <AuthorPage>
            <AnalyticsPage />
          </AuthorPage>
        </ProtectedRoute>
      </Route>

      <Route path={LEGACY_TEST_ANALYTICS_ROUTE}>
        <ProtectedRoute requiredPermission="analytics.read">
          <WindowPage><LegacyTestAnalyticsRedirect /></WindowPage>
        </ProtectedRoute>
      </Route>

      {/* PRD-52: окно рецензента — полноэкранное, без авторской оболочки. Права
          решает сервер по гранту `review`, поэтому capability здесь не требуется:
          у внешнего рецензента её и не будет. */}
      <Route path="/review/tests/:testId">
        <ProtectedRoute>
          <WindowPage><ReviewPlayerPage /></WindowPage>
        </ProtectedRoute>
      </Route>

      {/* PRD-18: in-service debug player — full-screen, no AuthorLayout (like take-test). */}
      <Route path="/author/tests/:testId/debug">
        <ProtectedRoute requiredPermission="tests.debug.play">
          <WindowPage><DebugPlayerPage /></WindowPage>
        </ProtectedRoute>
      </Route>

      {/* «Сценарий в ИС», plan Э2 (Э2-1): the scenario editor window — full-screen, its own tab, no AuthorLayout. */}
      <Route path="/author/questions/:id/scenario">
        <ProtectedRoute requiredPermission="questions.manage">
          <WindowPage><SimEditorPage /></WindowPage>
        </ProtectedRoute>
      </Route>

      <Route path="/author/users">
        <ProtectedRoute requiredPermission="users.read">
          <AuthorPage>
            <UsersPage />
          </AuthorPage>
        </ProtectedRoute>
      </Route>

      <Route path="/author/groups">
        <ProtectedRoute requiredPermission="groups.manage">
          <AuthorPage>
            <GroupsPage />
          </AuthorPage>
        </ProtectedRoute>
      </Route>

      <Route path="/author/import">
        <ProtectedRoute requiredPermission={IMPORT_CAPABILITIES}>
          <AuthorPage>
            <ImportPage />
          </AuthorPage>
        </ProtectedRoute>
      </Route>

      <Route path="/author/logs">
        <ProtectedRoute requiredPermission="logs.read">
          <AuthorPage>
            <LogsPage />
          </AuthorPage>
        </ProtectedRoute>
      </Route>

      <Route path="/learner">
        <ProtectedRoute requiredPermission="attempts.self.read">
          <LearnerLayout>
            <LearnerTestListPage />
          </LearnerLayout>
        </ProtectedRoute>
      </Route>

      <Route path="/learner/test/:testId">
        <ProtectedRoute requiredPermission="attempts.take">
          <TakeTestPage />
        </ProtectedRoute>
      </Route>

      <Route path="/learner/result/:attemptId">
        <ProtectedRoute requiredPermission="attempts.self.read">
          <LearnerLayout>
            <ResultPage />
          </LearnerLayout>
        </ProtectedRoute>
      </Route>

      <Route path="/learner/history">
        <ProtectedRoute requiredPermission="attempts.self.read">
          <LearnerLayout>
            <HistoryPage />
          </LearnerLayout>
        </ProtectedRoute>
      </Route>

      <Route component={NotFound} />
    </Switch>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <ToastProvider>
          <AuthProvider>
            <Router />
          </AuthProvider>
        </ToastProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}

export default App;
