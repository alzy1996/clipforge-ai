/** Our own mark: a clip frame with an orange playhead. */
export function Logo({ size = 24 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false" className="shrink-0">
      <rect x="2.5" y="5" width="19" height="14" rx="3.5" fill="none" stroke="var(--text)" strokeWidth="1.75" />
      <path d="M9.5 9.2v5.6l4.6-2.8z" fill="var(--text)" />
      <rect x="16.4" y="2.5" width="2.2" height="19" rx="1.1" fill="var(--playhead)" />
    </svg>
  );
}
