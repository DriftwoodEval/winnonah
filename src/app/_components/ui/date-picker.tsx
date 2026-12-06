"use client";

import * as React from "react"
import { ChevronDownIcon } from "lucide-react"

import { Button } from "@ui/button"
import { Calendar } from "@ui/calendar"
import { Label } from "@ui/label"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@ui/popover"
import { cn } from "~/lib/utils"

interface DatePickerProps {
  id: string
  date: Date | undefined
  setDate: (date: Date | undefined) => void
  label?: string
  disabled?: boolean
  allowClear?: boolean
  placeholder?: string
  flexDirection?: "flex-col" | "flex-row"
  size?: "sm" | "default"
  triggerClassName?: string
  /** Earlier days are not selectable. */
  minDate?: Date
}

export function DatePicker({
  id,
  date,
  setDate,
  label,
  disabled = false,
  allowClear = false,
  placeholder = "Select date",
  flexDirection = "flex-col",
  size = "sm",
  triggerClassName,
  minDate,
}: DatePickerProps) {
  const [open, setOpen] = React.useState(false)

  return (
    <div className={`flex ${flexDirection} gap-2`}>
      {label && <Label htmlFor={id}>{label}</Label>}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            variant="outline"
            size={size}
            id={id}
            className={cn("max-w-32 justify-between font-normal", !date && "text-muted-foreground", triggerClassName)}
            disabled={disabled}
          >
            {date ? date.toLocaleDateString() : placeholder}
            <ChevronDownIcon />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-auto overflow-hidden p-0" align="start">
          <Calendar
            mode="single"
            selected={date}
            onSelect={(selectedDate) => {
              let newDate = selectedDate;

              if (allowClear && date && selectedDate) {
                const isSameDay = date.getFullYear() === selectedDate.getFullYear() && date.getMonth() === selectedDate.getMonth() && date.getDate() === selectedDate.getDate();
                if (isSameDay) {
                  newDate = undefined;
                }
              }

              setDate(newDate)
              setOpen(false)
            }}
            disabled={disabled || (minDate ? { before: minDate } : undefined)}
          />
        </PopoverContent>
      </Popover>
    </div>
  )
}
