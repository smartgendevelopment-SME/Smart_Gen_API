import "express";

declare global {
  namespace Express {
    interface User {
      id: string;
      email: string;
      role: "ADMIN" | "MANAGER" | "TECHNICIAN" | "CUSTOMER" | "FRONT_DESK";
      tenantId: string;
      shopId: string | null;
    }

    interface Request {
      user?: User;
    }
  }
}

export {};
