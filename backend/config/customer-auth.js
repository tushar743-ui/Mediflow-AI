import { createClerkClient, verifyToken } from '@clerk/backend';
import { query } from './database.js';

const clerk = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });

export const identity = {
  async verifiedEmail(token) {
    const claims = await verifyToken(token, { secretKey: process.env.CLERK_SECRET_KEY });
    const user = await clerk.users.getUser(claims.sub);
    const email = user.emailAddresses.find(address => address.id === user.primaryEmailAddressId);
    return email?.verification?.status === 'verified' ? email.emailAddress : null;
  },
};

export async function requireCustomer(req, res, next) {
  const token = req.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) return res.sendStatus(401);
  try {
    req.customerEmail = await identity.verifiedEmail(token);
  } catch {
    return res.sendStatus(401);
  }
  if (!req.customerEmail) return res.sendStatus(403);
  try {
    const { rows } = await query('SELECT * FROM consumers WHERE lower(email) = lower($1)', [req.customerEmail]);
    req.customer = rows[0];
    if (!req.customer && req.path !== '/api/consumers') return res.sendStatus(404);
    next();
  } catch (error) {
    next(error);
  }
}
