// UI primitives (ARCH §11 WP0 item 8, DESIGN §4.0, §4.4, §4.5, §4.11, §4.15, §4.16). Every feature builds
// on these instead of writing its own; they reference only --lt-* tokens (ARCH §2.2 rule 9).

export { Avatar, AvatarStack, stackSlots, type AvatarPerson, type AvatarProps, type AvatarSize, type AvatarStackProps, type StackPerson } from './Avatar.tsx';
export { Badge, formatCount, type BadgeProps, type BadgeVariant } from './Badge.tsx';
export { Button, type ButtonProps, type ButtonSize, type ButtonVariant } from './Button.tsx';
export { ConnectionIndicator, connectionLabel, NET_QUALITY_LABELS, type ConnectionIndicatorProps } from './ConnectionIndicator.tsx';
export { Dialog, DialogSection, type DialogProps, type DialogSize } from './Dialog.tsx';
export { LayerContainerContext, Portal, type Placement, type VirtualElement } from './floating.tsx';
export { HoverCard, type HoverCardProps } from './HoverCard.tsx';
export { IconButton, type IconButtonProps, type IconButtonSize } from './IconButton.tsx';
export { avatarInitials, initialsCount } from './initials.ts';
export { Input, type InputProps } from './Input.tsx';
export { Menu, type MenuEntry, type MenuProps } from './Menu.tsx';
export { Popover, type PopoverProps } from './Popover.tsx';
export { PresenceBadge, presenceLine, type PresenceBadgeProps, type PresencePerson } from './PresenceBadge.tsx';
export { RoleBadge, ROLE_LABELS, type RoleBadgeProps } from './RoleBadge.tsx';
export { SegmentedControl, type SegmentedControlProps, type SegmentOption } from './SegmentedControl.tsx';
export { formatShortcut, isMacPlatform } from './shortcut.ts';
export { Skeleton, type SkeletonProps } from './Skeleton.tsx';
export { Spinner, type SpinnerProps } from './Spinner.tsx';
export { Switch, type SwitchProps } from './Switch.tsx';
export { tabPanelProps, Tabs, type TabItem, type TabsProps } from './Tabs.tsx';
export { clearToasts, dismissToast, toast, Toaster, type ToastKind, type ToastOptions } from './Toast.tsx';
export { Tooltip, type TooltipProps } from './Tooltip.tsx';
