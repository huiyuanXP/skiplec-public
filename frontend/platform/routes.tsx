import { lazy, type ComponentType } from 'react'
import type { Resource } from 'i18next'
import { Navigate } from 'react-router-dom'
import type { Context } from '@deepseek-ai/cordis'
import type { RouteContribution } from './routeCatalog'
import { registerRoute } from './routeCatalog'
import { settingsSectionUrl } from '../pages/Settings/settingsRouting'

export interface HostedPages {
  home: RouteContribution
  terms: RouteContribution
  tokens: RouteContribution
  resources: Resource
  LoginNotice: ComponentType
  Agreement: ComponentType
  Prompt: ComponentType
}

const entries = import.meta.glob<{ hosted: HostedPages }>('./hosted/index.tsx', { eager: true })
export const hosted = import.meta.env.VITE_AUTH_MODE === 'local' ? undefined : entries['./hosted/index.tsx']?.hosted

const ApiConfig = lazy(() => import('../pages/ApiConfig').then((m) => ({ default: m.ApiConfig })))
const Courses = lazy(() => import('../pages/Courses').then((m) => ({ default: m.CoursesPage })))
const CourseMapPage = lazy(() => import('../pages/Courses/CourseMapPage').then((m) => ({ default: m.CourseMapPage })))
const GlobalGraphPage = lazy(() =>
  import('../pages/Courses/GlobalGraphPage').then((m) => ({ default: m.GlobalGraphPage })),
)
const CourseLessons = lazy(() => import('../pages/Courses').then((m) => ({ default: m.CourseLessonsPage })))
const LessonDetail = lazy(() => import('../pages/Courses').then((m) => ({ default: m.LessonDetailPage })))
const KnowledgePage = lazy(() => import('../pages/Knowledge').then((m) => ({ default: m.KnowledgePage })))
const ReviewPage = lazy(() => import('../pages/Review').then((m) => ({ default: m.ReviewPage })))
const HtmlNotes = lazy(() => import('../pages/HtmlNotes').then((m) => ({ default: m.HtmlNotes })))
const NoteRegeneratePage = lazy(() =>
  import('../pages/HtmlNotes/NoteRegeneratePage').then((m) => ({ default: m.NoteRegeneratePage })),
)
const PaperReader = lazy(() => import('../pages/PaperReader').then((m) => ({ default: m.PaperReader })))
const SettingsPage = lazy(() => import('../pages/Settings/SettingsPage').then((m) => ({ default: m.SettingsPage })))
const ResourceManagement = lazy(() =>
  import('../pages/ResourceManagement').then((m) => ({ default: m.ResourceManagement })),
)
const LocalUsagePage = lazy(() => import('../pages/LocalUsagePage').then((m) => ({ default: m.LocalUsagePage })))
const Login = lazy(() => import('../pages/Login').then((m) => ({ default: m.Login })))
const SharedNotePage = lazy(() =>
  import('../pages/SharedNote/SharedNotePage').then((m) => ({ default: m.SharedNotePage })),
)
const AdminDashboard = lazy(() => import('../pages/Admin/AdminDashboard').then((m) => ({ default: m.AdminDashboard })))

export const CORE_ROUTES: RouteContribution[] = [
  hosted?.home ?? {
    id: 'home',
    path: '/',
    guard: 'public',
    layout: 'none',
    render: () => <Navigate to="/html-notes" replace />,
  },
  {
    id: 'login',
    path: '/login',
    guard: 'public',
    layout: 'none',
    render: () => <Login />,
  },
  {
    id: 'sign-up',
    path: '/sign-up',
    guard: 'public',
    layout: 'none',
    render: () => <Login initialMode="signup" />,
  },
  {
    id: 'shares',
    path: '/shares',
    guard: 'auth',
    layout: 'none',
    render: () => <Navigate to={settingsSectionUrl('shares')} replace />,
  },
  { id: 'shared-note', path: '/shared/:shareId', guard: 'public', layout: 'none', render: () => <SharedNotePage /> },
  ...(hosted ? [hosted.terms] : []),
  {
    id: 'html-notes',
    path: '/html-notes',
    guard: 'auth',
    layout: 'app',
    render: (ctx) => <HtmlNotes renderSlot={ctx.renderSlot} useWorkbenchPanels={ctx.useWorkbenchPanels} />,
  },
  {
    id: 'note-regenerate',
    path: '/notes/:taskFolder/regenerate',
    guard: 'auth',
    layout: 'app',
    render: () => <NoteRegeneratePage />,
  },
  { id: 'courses', path: '/courses', guard: 'auth', layout: 'app', render: (ctx) => <Courses renderSlot={ctx.renderSlot} /> },
  { id: 'courses-graph', path: '/courses/graph', guard: 'auth', layout: 'app', render: () => <GlobalGraphPage /> },
  { id: 'course-map', path: '/courses/:courseId/map', guard: 'auth', layout: 'app', render: () => <CourseMapPage /> },
  { id: 'course-lessons', path: '/courses/:courseId', guard: 'auth', layout: 'app', render: () => <CourseLessons /> },
  {
    id: 'lesson-detail',
    path: '/courses/:courseId/lessons/:taskId',
    guard: 'auth',
    layout: 'app',
    render: () => <LessonDetail />,
  },
  {
    id: 'knowledge',
    path: '/knowledge',
    guard: 'auth',
    layout: 'app',
    render: (ctx) => <KnowledgePage renderSlot={ctx.renderSlot} useWorkbenchPanels={ctx.useWorkbenchPanels} />,
  },
  { id: 'review', path: '/review', guard: 'auth', layout: 'app', render: () => <ReviewPage /> },
  {
    id: 'paper-reader',
    path: '/paper-reader',
    guard: 'auth',
    layout: 'app',
    render: (ctx) => <PaperReader renderSlot={ctx.renderSlot} usePaperPanels={ctx.usePaperPanels} />,
  },
  { id: 'setting', path: '/setting', guard: 'auth', layout: 'app', render: (ctx) => <SettingsPage renderSlot={ctx.renderSlot} /> },
  { id: 'api-config', path: '/api-config', guard: 'admin', layout: 'app', render: () => <ApiConfig /> },
  {
    id: 'resource-management',
    path: '/resource-management',
    guard: 'auth',
    layout: 'app',
    render: () => <ResourceManagement />,
  },
  hosted?.tokens ?? { id: 'tokens', path: '/tokens', guard: 'auth', layout: 'app', render: () => <LocalUsagePage /> },
  { id: 'admin', path: '/admin', guard: 'admin', layout: 'app', render: () => <AdminDashboard /> },
  { id: 'fallback', path: '*', guard: 'public', layout: 'none', render: () => <Navigate to="/" replace /> },
]

export const routesPlugin = {
  name: 'skiplec-routes',
  inject: ['slots', 'routeCatalog'],
  apply(ctx: Context) {
    for (const route of CORE_ROUTES) registerRoute(ctx, route)
  },
}
