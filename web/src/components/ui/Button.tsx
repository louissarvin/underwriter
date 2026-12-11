import { Link } from '@tanstack/react-router'
import type { LinkProps } from '@tanstack/react-router'
import type { ComponentProps, ReactNode } from 'react'
import { cnm } from '@/utils/style'

type Variant = 'primary' | 'soft' | 'ghost'
type Size = 'md' | 'sm'

const base =
  'inline-flex items-center justify-center gap-2 rounded-full font-medium whitespace-nowrap select-none transition-[transform,background-color,color] duration-[400ms] ease-out-quint active:scale-[0.985] hover-hover:scale-[0.985]'
const variants: Record<Variant, string> = {
  primary:
    'bg-cobalt text-white dark:text-[#0b0d12] hover-hover:bg-[color-mix(in_srgb,var(--cobalt)_88%,black)]',
  soft: 'bg-cobalt-soft text-cobalt hover-hover:bg-[color-mix(in_srgb,var(--cobalt)_18%,transparent)]',
  ghost:
    'bg-[color-mix(in_srgb,var(--ink)_6%,transparent)] text-ink hover-hover:bg-[color-mix(in_srgb,var(--ink)_10%,transparent)]',
}
const sizes: Record<Size, string> = {
  md: 'h-12 px-6 text-[15px]',
  sm: 'h-11 px-5 text-sm',
}

interface Common {
  variant?: Variant
  size?: Size
  className?: string
  children: ReactNode
}

type RouterProps = Common & Pick<LinkProps, 'to' | 'hash' | 'params' | 'search'>
type ExternalProps = Common & { href: string } & Omit<
    ComponentProps<'a'>,
    'href' | 'className' | 'children'
  >
type ButtonProps = Common &
  Omit<ComponentProps<'button'>, 'className' | 'children'>

export function RouteButton({
  variant = 'primary',
  size = 'md',
  className,
  children,
  ...link
}: RouterProps) {
  return (
    <Link
      {...link}
      className={cnm(base, variants[variant], sizes[size], className)}
    >
      {children}
    </Link>
  )
}

export function ExternalButton({
  variant = 'primary',
  size = 'md',
  className,
  children,
  ...a
}: ExternalProps) {
  return (
    <a
      {...a}
      target="_blank"
      rel="noopener noreferrer"
      className={cnm(base, variants[variant], sizes[size], className)}
    >
      {children}
    </a>
  )
}

export function Button({
  variant = 'primary',
  size = 'md',
  className,
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      {...rest}
      className={cnm(base, variants[variant], sizes[size], className)}
    >
      {children}
    </button>
  )
}
