import {
  ChevronsUpDownIcon,
  FileDownIcon,
  FileUpIcon,
  FolderIcon,
  HomeIcon,
  LibraryIcon,
  LogOutIcon,
  MenuIcon,
  MoonIcon,
  SearchIcon,
  SunIcon,
  UploadIcon,
  type LucideIcon,
} from 'lucide-react';
import { Fragment, useEffect, useRef, useState, type SyntheticEvent } from 'react';
import { Link, Outlet, useLocation, useNavigate } from 'react-router';
import { useDashboard } from '../api/dashboard-queries.js';
import { useMe } from '../api/queries.js';
import { BrandMark } from '../components/BrandMark.js';
import { useColorMode } from '../theme/color-mode.js';
import { useBrand, useBreadcrumbItems, useServices } from './context.js';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from '@/components/ui/sidebar';
import { Toaster } from '@/components/ui/sonner';
import { cn } from '@/lib/utils';

interface NavItem {
  readonly text: string;
  readonly href: string;
  readonly icon: LucideIcon;
}

const NAV_GROUPS: readonly { readonly label: string; readonly items: readonly NavItem[] }[] = [
  {
    label: 'Catalog',
    items: [
      { text: 'Home', href: '/', icon: HomeIcon },
      { text: 'Works', href: '/works', icon: LibraryIcon },
      { text: 'Collections', href: '/collections', icon: FolderIcon },
    ],
  },
  {
    label: 'Ingest & data',
    items: [
      { text: 'Batches', href: '/batches', icon: UploadIcon },
      { text: 'Exports', href: '/exports', icon: FileDownIcon },
      { text: 'Imports', href: '/imports', icon: FileUpIcon },
    ],
  },
];

const NAV_ITEMS = NAV_GROUPS.flatMap((group) => group.items);

/** The nav item whose section the path is in (`/works/123` is under Works; `/` only Home). */
function activeHref(pathname: string): string | undefined {
  return NAV_ITEMS.map((item) => item.href)
    .filter((href) => (href === '/' ? pathname === '/' : pathname.startsWith(href)))
    .sort((a, b) => b.length - a.length)[0];
}

/** shadcn's sidebar keeps its open state in a cookie; read it back on load. */
function sidebarOpenFromCookie(): boolean {
  return !/(?:^|;\s*)sidebar_state=false/.test(document.cookie);
}

/**
 * The signed-in frame (design board, "Reading Room"): a collapsible sidebar with the brand,
 * work search, grouped navigation and the account menu; a slim top bar with the sidebar toggle,
 * breadcrumbs and the light/dark switch; toasts bottom right. On phones the sidebar becomes a
 * sheet and a tab bar holds the main sections.
 */
export function AppShell() {
  const brand = useBrand();
  useEffect(() => {
    document.title = `${brand.name} – Staff`;
  }, [brand.name]);
  return (
    <SidebarProvider defaultOpen={sidebarOpenFromCookie()}>
      <AppSidebar />
      <div className="flex min-w-0 flex-1 flex-col bg-background">
        <TopBar />
        <main id="main" className="flex-1 px-4 pt-5 pb-24 sm:px-8 sm:pt-6 md:pb-10">
          <Outlet />
        </main>
      </div>
      <PhoneTabBar />
      <Toaster position="bottom-right" mobileOffset={{ bottom: 80 }} />
    </SidebarProvider>
  );
}

function AppSidebar() {
  const { config } = useServices();
  const brand = useBrand();
  const location = useLocation();
  const active = activeHref(location.pathname);
  const dashboard = useDashboard();
  const counts: Partial<Record<string, string>> = {
    '/works': dashboard.data?.works.total.toString(),
    '/collections': dashboard.data?.collections.total.toString(),
  };
  const batchesNeedAttention = (dashboard.data?.attention.batches.length ?? 0) > 0;
  const { isMobile, setOpenMobile } = useSidebar();

  return (
    <Sidebar>
      <SidebarHeader className="gap-3 px-4 pt-4 pb-2">
        <Link
          to="/"
          className="flex items-center gap-2.5 rounded-md outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <BrandMark />
          <span className="min-w-0 leading-tight">
            <span className="block truncate font-heading text-[15px] font-semibold text-sidebar-foreground">
              {brand.name}
            </span>
            <span className="block truncate text-xs text-muted-foreground">
              Staff workspace{config.stage === 'demo' ? '' : ` · ${config.stage}`}
            </span>
          </span>
        </Link>
        <WorkSearch />
      </SidebarHeader>
      <SidebarContent>
        <nav aria-label="Main" className="px-2">
          {NAV_GROUPS.map((group) => (
            <SidebarGroup key={group.label} className="px-0 py-1">
              <SidebarGroupLabel className="h-7 px-2 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                {group.label}
              </SidebarGroupLabel>
              <SidebarMenu>
                {group.items.map((item) => {
                  const isActive = item.href === active;
                  return (
                    <SidebarMenuItem key={item.href}>
                      <SidebarMenuButton
                        isActive={isActive}
                        className="h-8 text-sidebar-foreground/85 data-active:text-sidebar-foreground data-active:shadow-xs data-active:ring-1 data-active:ring-sidebar-border"
                        render={
                          <Link
                            to={item.href}
                            {...(isActive ? { 'aria-current': 'page' as const } : {})}
                            onClick={() => {
                              if (isMobile) setOpenMobile(false);
                            }}
                          />
                        }
                      >
                        <item.icon
                          aria-hidden="true"
                          className={cn(isActive ? 'text-primary-text' : 'text-muted-foreground')}
                        />
                        <span>{item.text}</span>
                      </SidebarMenuButton>
                      {counts[item.href] !== undefined && (
                        <SidebarMenuBadge className="text-xs font-normal text-muted-foreground tabular-nums">
                          {counts[item.href]}
                        </SidebarMenuBadge>
                      )}
                      {item.href === '/batches' && batchesNeedAttention && (
                        <SidebarMenuBadge>
                          <span className="size-2 rounded-full bg-destructive" />
                          <span className="sr-only">(needs attention)</span>
                        </SidebarMenuBadge>
                      )}
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            </SidebarGroup>
          ))}
        </nav>
      </SidebarContent>
      <SidebarFooter className="p-2">
        <AccountMenu />
      </SidebarFooter>
    </Sidebar>
  );
}

/** "Search works…": opens the Works list for the text; ⌘K / Ctrl+K focuses it. */
function WorkSearch() {
  const navigate = useNavigate();
  const [text, setText] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === 'k' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        input.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, []);
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    const q = text.trim();
    void navigate(q === '' ? '/works' : `/works?q=${encodeURIComponent(q)}`);
    setText('');
  };
  return (
    <form role="search" aria-label="Works" onSubmit={submit}>
      <div className="flex h-8 items-center gap-2 rounded-md border border-input bg-card px-2.5 text-sm shadow-xs focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50">
        <SearchIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <input
          ref={input}
          type="search"
          name="q"
          aria-label="Search all works"
          placeholder="Search works…"
          value={text}
          onChange={(event) => {
            setText(event.target.value);
          }}
          className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
        />
        <kbd className="hidden rounded border border-input px-1.5 font-mono text-[11px] text-muted-foreground sm:block">
          ⌘K
        </kbd>
      </div>
    </form>
  );
}

function initialsOf(username: string): string {
  const parts = username.split(/[^A-Za-z0-9]+/).filter((part) => part !== '');
  const letters =
    parts.length > 1 ? `${parts[0]?.[0] ?? ''}${parts[1]?.[0] ?? ''}` : username.slice(0, 2);
  return letters.toUpperCase();
}

const ROLE_LABEL = { viewer: 'Viewer', editor: 'Editor', admin: 'Admin' } as const;

function AccountMenu() {
  const { config, session } = useServices();
  const me = useMe();
  const username = me.data?.username ?? 'Account';
  const role = me.data?.role;
  const roleText = role === undefined ? '' : role === null ? 'No role' : ROLE_LABEL[role];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            aria-label={`Account: ${username}`}
            className="flex w-full items-center gap-2.5 rounded-lg p-2 text-left outline-none hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 data-popup-open:bg-sidebar-accent"
          />
        }
      >
        <span
          aria-hidden="true"
          className="grid size-8 shrink-0 place-items-center rounded-full bg-primary/15 text-xs font-semibold text-primary-text"
        >
          {initialsOf(username)}
        </span>
        <span className="min-w-0 flex-1 leading-tight">
          <span className="block truncate text-sm font-medium text-sidebar-foreground">
            {username}
          </span>
          <span className="block truncate text-xs text-muted-foreground">{roleText}</span>
        </span>
        <ChevronsUpDownIcon aria-hidden="true" className="size-4 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="w-60">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="px-2 py-1.5">
            <span className="block text-sm font-medium text-foreground">{username}</span>
            <span className="block text-xs font-normal text-muted-foreground">
              {role === null
                ? 'No role: ask an admin to add you to a group'
                : `${roleText} · ${config.stage} stage`}
            </span>
          </DropdownMenuLabel>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          onClick={() => {
            void session.signOut();
          }}
        >
          <LogOutIcon aria-hidden="true" />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ColorModeToggle() {
  const [mode, setMode] = useColorMode();
  const dark = mode === 'dark';
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label="Dark mode"
      aria-pressed={dark}
      title={dark ? 'Switch to light mode' : 'Switch to dark mode'}
      onClick={() => {
        setMode(dark ? 'light' : 'dark');
      }}
    >
      {dark ? <SunIcon aria-hidden="true" /> : <MoonIcon aria-hidden="true" />}
    </Button>
  );
}

function TopBar() {
  const crumbs = useBreadcrumbItems();
  return (
    <header className="sticky top-0 z-10 flex h-13 shrink-0 items-center gap-3 border-b bg-card/95 px-3 backdrop-blur sm:px-6">
      <SidebarTrigger aria-label="Toggle sidebar" className="hidden md:inline-flex" />
      <BrandLinkOnPhone />
      <span aria-hidden="true" className="hidden h-4 w-px bg-border md:block" />
      {crumbs.length > 0 && (
        <Breadcrumb aria-label="Breadcrumbs" className="min-w-0 flex-1">
          <BreadcrumbList className="flex-nowrap text-sm">
            {crumbs.map((crumb, index) => {
              const last = index === crumbs.length - 1;
              return (
                <Fragment key={`${crumb.href}-${String(index)}`}>
                  {index > 0 && <BreadcrumbSeparator className="hidden sm:block" />}
                  <BreadcrumbItem className={cn('min-w-0', !last && 'hidden sm:inline-flex')}>
                    {last ? (
                      <BreadcrumbPage className="truncate font-medium">{crumb.text}</BreadcrumbPage>
                    ) : (
                      <BreadcrumbLink render={<Link to={crumb.href} />} className="truncate">
                        {crumb.text}
                      </BreadcrumbLink>
                    )}
                  </BreadcrumbItem>
                </Fragment>
              );
            })}
          </BreadcrumbList>
        </Breadcrumb>
      )}
      <div className="ml-auto flex items-center gap-1">
        <ColorModeToggle />
      </div>
    </header>
  );
}

function BrandLinkOnPhone() {
  return (
    <Link to="/" aria-label="Home" className="md:hidden">
      <BrandMark className="size-7" />
    </Link>
  );
}

/** Phones: Home, Works, Collections, Batches and More (the full navigation in a sheet). */
function PhoneTabBar() {
  const location = useLocation();
  const active = activeHref(location.pathname);
  const { toggleSidebar } = useSidebar();
  const tabs = NAV_ITEMS.slice(0, 4);
  return (
    <nav
      aria-label="Sections"
      className="fixed inset-x-0 bottom-0 z-20 grid grid-cols-5 border-t bg-card pt-1.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:hidden"
    >
      {tabs.map((tab) => (
        <Link
          key={tab.href}
          to={tab.href}
          {...(tab.href === active ? { 'aria-current': 'page' as const } : {})}
          className={cn(
            'grid justify-items-center gap-0.5 text-[10px]',
            tab.href === active ? 'font-semibold text-primary-text' : 'text-muted-foreground',
          )}
        >
          <tab.icon aria-hidden="true" className="size-5" />
          {tab.text}
        </Link>
      ))}
      <button
        type="button"
        onClick={toggleSidebar}
        className="grid justify-items-center gap-0.5 text-[10px] text-muted-foreground"
      >
        <MenuIcon aria-hidden="true" className="size-5" />
        More
      </button>
    </nav>
  );
}
