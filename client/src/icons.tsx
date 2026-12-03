type IconProps = {
  size?: number;
};

const iconProps = (size: number) => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.8,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true as const,
});

export const BubbleIcon = ({ size = 24 }: IconProps) => (
  <svg {...iconProps(size)}>
    <path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8v.5Z" />
  </svg>
);

export const GlobeIcon = ({ size = 24 }: IconProps) => (
  <svg {...iconProps(size)}>
    <circle cx="12" cy="12" r="9" />
    <path d="M3 12h18" />
    <path d="M12 3a15 15 0 0 1 0 18" />
    <path d="M12 3a15 15 0 0 0 0 18" />
  </svg>
);

export const LockIcon = ({ size = 24 }: IconProps) => (
  <svg {...iconProps(size)}>
    <rect x="4" y="10" width="16" height="11" rx="2" />
    <path d="M8 10V7a4 4 0 0 1 8 0v3" />
  </svg>
);

export const HashIcon = ({ size = 24 }: IconProps) => (
  <svg {...iconProps(size)}>
    <path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18" />
  </svg>
);

export const PlusIcon = ({ size = 24 }: IconProps) => (
  <svg {...iconProps(size)}>
    <path d="M12 5v14M5 12h14" />
  </svg>
);

export const SendIcon = ({ size = 24 }: IconProps) => (
  <svg {...iconProps(size)}>
    <path d="m22 2-7 20-4-9-9-4 20-7Z" />
    <path d="M22 2 11 13" />
  </svg>
);

export const LeaveIcon = ({ size = 24 }: IconProps) => (
  <svg {...iconProps(size)}>
    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
    <path d="m16 17 5-5-5-5" />
    <path d="M21 12H9" />
  </svg>
);

export const CopyIcon = ({ size = 24 }: IconProps) => (
  <svg {...iconProps(size)}>
    <rect x="9" y="9" width="11" height="11" rx="2" />
    <path d="M15 5H6a2 2 0 0 0-2 2v9" />
  </svg>
);

export const CheckIcon = ({ size = 24 }: IconProps) => (
  <svg {...iconProps(size)}>
    <path d="m4 12 5 5L20 6" />
  </svg>
);
