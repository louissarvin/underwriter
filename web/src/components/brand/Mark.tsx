export function Mark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 120 120"
      aria-hidden
      className={className}
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
    >
      <path d="M30 22v40a30 30 0 0 0 60 0V22" strokeWidth="16" />
      <path d="M18 104h84" strokeWidth="10" />
    </svg>
  )
}
