// Every icon of the app, by what it means and not by what it looks like, so that
// a meaning has one picture everywhere. The drawings are Lucide's.
//
// They are sized in em and take the colour of the text, so an icon fits the words
// next to it with nothing said where it is used.
import {
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  Coins,
  Cpu,
  Folder,
  Gauge,
  GitBranch,
  Keyboard,
  Paperclip,
  RotateCcw,
  RotateCw,
  ShieldCheck,
  Square,
  User,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";

const icon = (Drawing: LucideIcon, look = "") =>
  // Hidden from screen readers: the words, or the button's label, say it.
  function Icon({ className = "" }: { className?: string }) {
    return <Drawing aria-hidden size="1.25em" strokeWidth={2} className={`inline-block shrink-0 align-[-0.25em] ${look} ${className}`} />;
  };

export const AccountIcon = icon(User);
export const ApproveIcon = icon(ShieldCheck);
export const AttachIcon = icon(Paperclip);
export const AutoIcon = icon(Zap);
export const BranchIcon = icon(GitBranch);
export const CheckIcon = icon(Check);
export const CloseIcon = icon(X);
export const ContextIcon = icon(Brain);
export const DownIcon = icon(ChevronDown);
export const EffortIcon = icon(Gauge);
export const FolderIcon = icon(Folder);
export const KeyboardIcon = icon(Keyboard);
export const ModelIcon = icon(Cpu);
export const NewSessionIcon = icon(RotateCcw);
export const ResetsIcon = icon(Clock);
export const RestartIcon = icon(RotateCw);
export const RightIcon = icon(ChevronRight);
export const StopIcon = icon(Square, "fill-current scale-75");
export const TokensIcon = icon(Coins);
export const UpIcon = icon(ChevronUp);
