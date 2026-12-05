import { Request, Response } from 'express'
import { getRequestMeta, param } from '../../lib/controller-utils.js'
import * as ClientService from '../../services/admin/client.service.js'

export async function getAllClients(req: Request, res: Response) {
  try {
    const data = await ClientService.getAllClient()
    res.status(200).json({ status: 'success', data })
  } catch (err: any) {
    res.status(500).json({ status: 'error', message: err.message })
  }
}

export async function getClientById(req: Request, res: Response) {
  try {
    const data = await ClientService.getClientById(param(req.params.id))
    res.status(200).json({ status: 'success', data })
  } catch (err: any) {
    const status = err.message === 'Client not found' ? 404 : 500
    res.status(status).json({ status: 'error', message: err.message })
  }
}

export async function createClient(req: Request, res: Response) {
  try {
    const { userId } = getRequestMeta(req)
    const data = await ClientService.createClient(req.body, userId)
    res.status(201).json({ status: 'success', data })
  } catch (err: any) {
    res.status(err.status ?? 500).json({ status: 'error', message: err.message })
  }
}

export async function updateClient(req: Request, res: Response) {
  try {
    const { userId } = getRequestMeta(req)
    const data = await ClientService.updateClient(param(req.params.id), req.body, userId)
    res.status(200).json({ status: 'success', data })
  } catch (err: any) {
    res.status(err.status ?? 500).json({ status: 'error', message: err.message })
  }
}

export async function deleteClient(req: Request, res: Response) {
  try {
    const { userId } = getRequestMeta(req)
    await ClientService.deleteClient(param(req.params.id), userId)
    res.status(200).json({ status: 'success', message: 'Client archived successfully' })
  } catch (err: any) {
    res.status(500).json({ status: 'error', message: err.message })
  }
}

export async function deactivateClient(req: Request, res: Response) {
  try {
    const { userId } = getRequestMeta(req)
    const data = await ClientService.deactivateClient(param(req.params.id), userId, req.body.reason, req.body.notify === true)
    res.status(200).json({ status: 'success', message: 'Client deactivated', data })
  } catch (err: any) {
    const status = err.message.includes('not found') ? 404
      : err.message.includes('already') ? 409
      : 500
    res.status(status).json({ status: 'error', message: err.message })
  }
}

export async function activateClient(req: Request, res: Response) {
  try {
    const { userId } = getRequestMeta(req)
    const data = await ClientService.activateClient(param(req.params.id), userId)
    res.status(200).json({ status: 'success', message: 'Client activated', data })
  } catch (err: any) {
    const status = err.message.includes('not found') ? 404
      : err.message.includes('already') ? 409
      : 500
    res.status(status).json({ status: 'error', message: err.message })
  }
}