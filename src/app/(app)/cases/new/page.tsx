import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { startCase } from "@/lib/workflow";
import { Prisma } from "@/generated/prisma/client";
import type { ContractType, JobGrade, PartnerType, QualificationGrade } from "@/generated/prisma/client";
import NewCaseForm from "./NewCaseForm";

async function requireHr() {
  const session = await auth();
  if (!session || (session.user.role !== "ADMIN" && session.user.role !== "HR")) {
    redirect("/");
  }
  return session;
}

/** 케이스 생성 중 발생한 에러를 사용자에게 보여줄 안내 문구로 변환한다. */
function describeCaseCreationError(err: unknown): string {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
    const target = extractUniqueConstraintTarget(err);
    if (target.includes("employeeNumber")) return "이미 등록된 사번입니다. 사번을 확인해주세요.";
    if (target.includes("email")) return "이미 등록된 사내 이메일입니다. 다른 이메일을 입력하거나 비워두세요.";
    return "이미 등록된 정보가 있어 저장할 수 없습니다.";
  }
  console.error("케이스 생성 중 오류:", err);
  return err instanceof Error ? err.message : "케이스 생성 중 알 수 없는 오류가 발생했습니다.";
}

/**
 * Prisma P2002 에러에서 유니크 제약조건이 걸린 컬럼명을 뽑아낸다.
 * 드라이버 어댑터(@prisma/adapter-pg) 사용 시 meta.target 대신
 * meta.driverAdapterError.cause.constraint.index(예: employees_email_key)에 담겨온다.
 */
function extractUniqueConstraintTarget(err: Prisma.PrismaClientKnownRequestError): string {
  const meta = err.meta as Record<string, unknown> | undefined;
  if (Array.isArray(meta?.target)) return meta.target.join(",");
  if (typeof meta?.target === "string") return meta.target;

  const driverAdapterError = meta?.driverAdapterError as
    | { cause?: { constraint?: { index?: string } } }
    | undefined;
  return driverAdapterError?.cause?.constraint?.index ?? "";
}

export default async function NewCasePage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  await requireHr();
  const params = await searchParams;

  const [branches, departments, offboardCandidates] = await Promise.all([
    prisma.branch.findMany({ orderBy: { displayOrder: "asc" } }),
    prisma.department.findMany({ orderBy: { displayOrder: "asc" } }),
    prisma.employee.findMany({
      // 이미 퇴사 처리되었거나 퇴사 절차가 진행중인 직원은 제외하고,
      // 그 외 전직원 현황판에 있는 모든 재직 상태(재직중/휴직/입사예정 등)를 검색 대상에 포함한다.
      where: { status: { notIn: ["TERMINATED", "PENDING_EXIT"] } },
      include: { department: true },
      orderBy: { name: "asc" },
    }),
  ]);

  async function createOnboarding(formData: FormData) {
    "use server";
    const session = await requireHr();

    const name = (formData.get("name") as string)?.trim();
    const employeeNumber = (formData.get("employeeNumber") as string)?.trim();
    const departmentId = formData.get("departmentId") as string;
    const hireDateRaw = formData.get("hireDate") as string;
    const checklistType = formData.get("checklistType") as
      | "GENERAL"
      | "EXPERIENCED_CPA"
      | "SIMPLIFIED"
      | "";

    if (!name || !employeeNumber || !departmentId || !hireDateRaw || !checklistType) {
      redirect(
        `/cases/new?error=${encodeURIComponent(
          "이름, 부서, 입사(예정)일, 제출서류 체크리스트 유형은 필수 입력 항목입니다."
        )}`
      );
    }

    const jobGrade = ((formData.get("jobGrade") as string) || null) as JobGrade | null;
    const partnerType =
      jobGrade === "PARTNER" ? (((formData.get("partnerType") as string) || null) as PartnerType | null) : null;
    const qualificationGrades = formData.getAll("qualificationGrades") as QualificationGrade[];
    const contractType = ((formData.get("contractType") as string) || "REGULAR") as ContractType;
    const birthDateRaw = formData.get("birthDate") as string;

    const employeeData = {
      name,
      employeeNumber,
      departmentId,
      contractType,
      jobGrade,
      partnerType,
      qualificationGrades,
      birthDate: birthDateRaw ? new Date(birthDateRaw) : null,
      hireDate: new Date(hireDateRaw),
      email: (formData.get("email") as string) || null,
      phone: (formData.get("phone") as string) || null,
      status: "PENDING_ENTRY" as const,
    };

    let employeeCaseId: string;
    try {
      const employee = await prisma.employee.create({ data: employeeData });
      const employeeCase = await startCase({
        employeeId: employee.id,
        type: "ONBOARDING",
        initiatedById: session.user.id,
        note: (formData.get("note") as string) || undefined,
        checklistType,
      });
      employeeCaseId = employeeCase.id;
    } catch (err) {
      redirect(`/cases/new?error=${encodeURIComponent(describeCaseCreationError(err))}`);
    }

    redirect(`/cases/${employeeCaseId}`);
  }

  async function createOffboarding(formData: FormData) {
    "use server";
    const session = await requireHr();

    const employeeId = formData.get("employeeId") as string;
    if (!employeeId) {
      redirect(`/cases/new?error=${encodeURIComponent("퇴사 대상 직원을 선택해주세요.")}`);
    }

    const reason = formData.get("reason") as string;
    const reasonDetail = (formData.get("reasonDetail") as string)?.trim();
    const reasonText = reason === "기타" && reasonDetail ? reasonDetail : reason;
    const note = (formData.get("note") as string)?.trim();

    let employeeCaseId: string;
    try {
      const employeeCase = await startCase({
        employeeId,
        type: "OFFBOARDING",
        initiatedById: session.user.id,
        note: [reasonText, note].filter(Boolean).join(" · ") || undefined,
      });
      employeeCaseId = employeeCase.id;
    } catch (err) {
      redirect(`/cases/new?error=${encodeURIComponent(describeCaseCreationError(err))}`);
    }

    redirect(`/cases/${employeeCaseId}`);
  }

  return (
    <div className="space-y-6">
      <h1 className="text-lg font-semibold text-slate-900">입퇴사 케이스 생성</h1>
      <NewCaseForm
        branches={branches}
        departments={departments}
        activeEmployees={offboardCandidates.map((e) => ({
          id: e.id,
          name: e.name,
          employeeNumber: e.employeeNumber,
          departmentName: e.department.name,
        }))}
        createOnboarding={createOnboarding}
        createOffboarding={createOffboarding}
        errorMessage={params.error}
      />
    </div>
  );
}
