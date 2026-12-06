import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Select } from "@/components/ui/select";
import { pickOption, selectedValue } from "../../test/select.ts";
import {
  Sidebar,
  SidebarContent,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar";
import { Toaster } from "@/components/ui/sonner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

test("Button: варианты, размеры и disabled", async () => {
  const user = userEvent.setup();
  const onClick = vi.fn();
  render(
    <>
      <Button onClick={onClick}>Сохранить</Button>
      <Button variant="outline" size="sm">
        Отмена
      </Button>
      <Button variant="destructive" disabled onClick={onClick}>
        Удалить
      </Button>
    </>,
  );

  const save = screen.getByRole("button", { name: "Сохранить" });
  expect(save.dataset.slot).toBe("button");
  expect(save.dataset.variant).toBe("default");
  expect(save.className).toContain("h-8");
  expect(save.className).toContain("focus-visible:ring");

  const cancel = screen.getByRole("button", { name: "Отмена" });
  expect(cancel.dataset.variant).toBe("outline");
  expect(cancel.dataset.size).toBe("sm");
  expect(cancel.className).toContain("h-7");

  await user.click(save);
  expect(onClick).toHaveBeenCalledTimes(1);

  const del = screen.getByRole("button", { name: "Удалить" });
  expect((del as HTMLButtonElement).disabled).toBe(true);
  await user.click(del);
  expect(onClick).toHaveBeenCalledTimes(1);
});

test("Dialog: открывается, фокус внутри, Esc закрывает и возвращает фокус", async () => {
  const user = userEvent.setup();
  render(
    <Dialog>
      <DialogTrigger asChild>
        <Button>Открыть</Button>
      </DialogTrigger>
      <DialogContent>
        <DialogTitle>Заголовок</DialogTitle>
        <DialogDescription>Описание</DialogDescription>
        <input aria-label="Имя" />
      </DialogContent>
    </Dialog>,
  );

  const trigger = screen.getByRole("button", { name: "Открыть" });
  await user.click(trigger);
  const dialog = await screen.findByRole("dialog");
  expect(screen.getByText("Заголовок")).toBeTruthy();
  await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});

test("AlertDialog: роль alertdialog, Отмена закрывает", async () => {
  const user = userEvent.setup();
  const onAction = vi.fn();
  render(
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button>Удалить проект</Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogTitle>Точно удалить?</AlertDialogTitle>
        <AlertDialogDescription>Это нельзя отменить.</AlertDialogDescription>
        <AlertDialogCancel>Отмена</AlertDialogCancel>
        <AlertDialogAction onClick={onAction}>Удалить</AlertDialogAction>
      </AlertDialogContent>
    </AlertDialog>,
  );

  await user.click(screen.getByRole("button", { name: "Удалить проект" }));
  expect(await screen.findByRole("alertdialog")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Отмена" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(onAction).not.toHaveBeenCalled();
});

test("DropdownMenu: открывается кликом, пункт выбирается", async () => {
  const user = userEvent.setup();
  const onSelect = vi.fn();
  render(
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button>Действия</Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem onSelect={onSelect}>Переименовать</DropdownMenuItem>
        <DropdownMenuItem>Удалить</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>,
  );

  await user.click(screen.getByRole("button", { name: "Действия" }));
  expect(await screen.findByRole("menu")).toBeTruthy();
  await user.click(screen.getByRole("menuitem", { name: "Переименовать" }));
  expect(onSelect).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
});

test("Tooltip: показывает текст по фокусу", async () => {
  const user = userEvent.setup();
  render(
    <Tooltip>
      <TooltipTrigger asChild>
        <Button>Наведи</Button>
      </TooltipTrigger>
      <TooltipContent>Подсказка</TooltipContent>
    </Tooltip>,
  );

  expect(screen.queryByRole("tooltip")).toBeNull();
  await user.tab();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Наведи" }));
  expect((await screen.findByRole("tooltip")).textContent).toContain("Подсказка");
});

test("Tabs: переключают панель", async () => {
  const user = userEvent.setup();
  render(
    <Tabs defaultValue="one">
      <TabsList>
        <TabsTrigger value="one">Первая</TabsTrigger>
        <TabsTrigger value="two">Вторая</TabsTrigger>
      </TabsList>
      <TabsContent value="one">Панель 1</TabsContent>
      <TabsContent value="two">Панель 2</TabsContent>
    </Tabs>,
  );

  expect(screen.getByRole("tabpanel").textContent).toBe("Панель 1");
  await user.click(screen.getByRole("tab", { name: "Вторая" }));
  expect(screen.getByRole("tabpanel").textContent).toBe("Панель 2");
  expect(screen.getByRole("tab", { name: "Вторая" }).getAttribute("aria-selected")).toBe("true");
});

test("Command: фильтрует пункты по вводу", async () => {
  const user = userEvent.setup();
  render(
    <Command>
      <CommandInput placeholder="Найти…" />
      <CommandList>
        <CommandEmpty>Ничего не найдено</CommandEmpty>
        <CommandItem>Доска</CommandItem>
        <CommandItem>Проекты</CommandItem>
        <CommandItem>Модели</CommandItem>
      </CommandList>
    </Command>,
  );

  expect(screen.getAllByRole("option")).toHaveLength(3);
  await user.type(screen.getByPlaceholderText("Найти…"), "проек");
  await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
  expect(screen.getByRole("option").textContent).toBe("Проекты");

  await user.clear(screen.getByPlaceholderText("Найти…"));
  await user.type(screen.getByPlaceholderText("Найти…"), "zzz");
  expect(await screen.findByText("Ничего не найдено")).toBeTruthy();
});

test("SidebarProvider + Sidebar рисуются, Ctrl+B сворачивает и запоминает в localStorage", async () => {
  const user = userEvent.setup();
  render(
    <SidebarProvider>
      <Sidebar>
        <SidebarContent>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton isActive>Доска</SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarContent>
      </Sidebar>
      <main>
        <SidebarTrigger />
      </main>
    </SidebarProvider>,
  );

  expect(screen.getByRole("button", { name: "Доска" }).dataset.active).toBe("true");
  const sidebar = document.querySelector<HTMLElement>('[data-slot="sidebar"]');
  expect(sidebar?.dataset.state).toBe("expanded");

  await user.keyboard("{Control>}b{/Control}");
  expect(sidebar?.dataset.state).toBe("collapsed");
  expect(window.localStorage.getItem("sheberhana.sidebar")).toBe("0");

  await user.click(screen.getByRole("button", { name: "Свернуть или развернуть меню" }));
  expect(sidebar?.dataset.state).toBe("expanded");
  expect(window.localStorage.getItem("sheberhana.sidebar")).toBe("1");
});

test("Toaster + toast показывает текст", async () => {
  render(<Toaster theme="light" />);
  toast("Задача сохранена");
  expect(await screen.findByText("Задача сохранена")).toBeTruthy();
});

test("Select: щелчок открывает список, выбор пункта вызывает onValueChange", async () => {
  const user = userEvent.setup();
  const onValueChange = vi.fn();
  render(
    <Select
      aria-label="Тема"
      value="system"
      onValueChange={onValueChange}
      options={[
        { value: "system", label: "Как в системе" },
        { value: "light", label: "Светлая" },
        { value: "dark", label: "Тёмная" },
      ]}
    />,
  );

  const field = screen.getByRole("combobox", { name: "Тема" });
  expect(field.textContent).toContain("Как в системе");
  expect(selectedValue(field)).toBe("system");
  await pickOption(user, field, "Тёмная");
  expect(onValueChange).toHaveBeenCalledWith("dark");
  expect(field.getAttribute("aria-expanded")).toBe("false");
});

test("Select: пустое значение допустимо, длинный список — с поиском", async () => {
  const user = userEvent.setup();
  const onValueChange = vi.fn();
  const options = [{ value: "", label: "Все" }, ...Array.from({ length: 12 }, (_, i) => ({ value: `m${i}`, label: `Модель ${i}` }))];
  render(<Select aria-label="Модель" value="" onValueChange={onValueChange} options={options} />);

  const field = screen.getByRole("combobox", { name: "Модель" });
  expect(field.textContent).toContain("Все");
  await user.click(field);
  await user.type(screen.getByRole("combobox", { name: "Поиск в списке" }), "11");
  const shown = within(screen.getByRole("listbox")).getAllByRole("option");
  expect(shown.map((o) => o.textContent)).toEqual(["Модель 11"]);
  await user.keyboard("{Enter}");
  expect(onValueChange).toHaveBeenCalledWith("m11");
});
